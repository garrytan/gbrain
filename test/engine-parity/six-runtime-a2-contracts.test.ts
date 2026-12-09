/**
 * Six A2 contracts, with populated SQL controls and private native fixture writers.
 * Native fixture access never exposes a new public writer or bypasses the reader under test.
 * Digest caches are not implemented on Rust: require an exact member refusal, not null/no-op success.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms, createSource, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms } = parityArms(testBackends());
const REQUEST = '00000000-0000-4000-8000-000000000099';
const MISSING = '00000000-0000-4000-8000-000000000098';
const WRITER = '00000000-0000-4000-8000-000000000011';
const native = (e: BrainEngine) => (e as unknown as RustEngine).openStore('A2-private-fixture').brain;
const put = (e: BrainEngine, slug: string, sourceId = 'default') => e.putPage(slug,
  { type: 'note', title: slug, compiled_truth: 'preserved body', timeline: '' }, { sourceId });

parityTest('readGuestMarks returns populated private-writer marks and promotion truth across source ids',
  { methods: ['readGuestMarks'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const a = await put(engine, 'notes/guest');
    const b = await put(engine, 'notes/guest', 'other');
    const clean = await put(engine, 'notes/unmarked');
    for (const [p, label] of [[a, 'Sender A'], [b, 'Sender B']] as const) {
      const mark = { sourceId: p.source_id, slug: p.slug, audienceMember: 'member-example', groupSlug: 'group-example',
        senderLabel: label, writerKind: 'local_cli', writerId: WRITER, requestId: REQUEST };
      if (backend === 'rust') expect(await native(engine).insertGuestMark(mark)).toBe(1);
      else await engine.executeRaw(`INSERT INTO guest_marks
        (page_id,source_id,slug_at_write,audience_member,group_slug,sender_label,saved_at,writer_kind,writer_id,request_id)
        VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9)`,
      [p.id, p.source_id, p.slug, mark.audienceMember, mark.groupSlug, label, mark.writerKind, WRITER, REQUEST]);
    }
    if (backend === 'rust') await native(engine).linkGuestPromotion({ guestPageId: a.id, targetSource: 'default',
      targetSlug: clean.slug, byKind: 'local_cli', byId: WRITER, requestId: REQUEST });
    else await engine.executeRaw(`INSERT INTO guest_promotions
      (guest_page_id,target_source_id,target_slug,promoted_by_kind,promoted_by_id,request_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [a.id, 'default', clean.slug, 'local_cli', WRITER, REQUEST]);
    const rows = await engine.readGuestMarks([b.id, a.id, clean.id, a.id, 2147483647]);
    expect(rows).toHaveLength(2);
    const out = rows.map(r => {
      expect([a.id, b.id]).toContain(r.page_id);
      expect(Number.isFinite(new Date(r.saved_at).getTime())).toBe(true);
      return { ...r, page_id: r.page_id === a.id ? 'a' : 'b', saved_at: 'validated-clock' };
    }).sort((a, b) => a.page_id.localeCompare(b.page_id));
    expect(out).toEqual(['a', 'b'].map((page_id, i) => ({ page_id, sender_label: `Sender ${i ? 'B' : 'A'}`,
      group_slug: 'group-example', audience_member: 'member-example', writer_kind: 'local_cli', writer_id: WRITER,
      promoted: i === 0, saved_at: 'validated-clock' })));
    await engine.softDeletePage(b.slug, { sourceId: 'other' });
    expect((await engine.readGuestMarks([b.id]))[0]?.sender_label).toBe('Sender B');
    expect(await engine.readGuestMarks([])).toEqual([]);
    return out;
  });

parityTest('readEntityAliasRows directly reads populated frontmatter and derived aliases without held public setup',
  { methods: ['readEntityAliasRows'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    for (const source of ['default', 'other']) await put(engine, 'people/entity-example', source);
    await put(engine, 'people/unlisted-example');
    const rows = [{ alias_norm: 'zulu', origin: 'declared' as const, case_sensitive: false, alias_text: 'Zulu' },
      { alias_norm: 'alpha', origin: 'subject' as const, case_sensitive: true, alias_text: 'Alpha' }];
    if (backend === 'rust') {
      await native(engine).setPageAliases('people/entity-example', 'default', ['middle']);
      await native(engine).replaceDerivedAliases('people/entity-example', 'default', rows);
      await native(engine).setPageAliases('people/entity-example', 'other', ['foreign']);
      await native(engine).setPageAliases('people/unlisted-example', 'default', ['excluded']);
    } else {
      await engine.setPageAliases('people/entity-example', 'default', ['middle']);
      await engine.replaceDerivedAliases('people/entity-example', 'default', rows);
      await engine.setPageAliases('people/entity-example', 'other', ['foreign']);
      await engine.setPageAliases('people/unlisted-example', 'default', ['excluded']);
    }
    const found = await engine.readEntityAliasRows('default', ['people/entity-example', 'missing', 'people/entity-example']);
    expect(found).toEqual([
      { slug: 'people/entity-example', alias_norm: 'alpha', origin: 'subject', alias_text: 'Alpha' },
      { slug: 'people/entity-example', alias_norm: 'middle', origin: 'frontmatter', alias_text: null },
      { slug: 'people/entity-example', alias_norm: 'zulu', origin: 'declared', alias_text: 'Zulu' },
    ]);
    expect((await engine.readEntityAliasRows('other', ['people/entity-example'])).map(r => r.alias_norm)).toEqual(['foreign']);
    expect(await engine.readEntityAliasRows('default', [])).toEqual([]);
    expect(await engine.readEntityAliasRows('missing', ['people/entity-example'])).toEqual([]);
    return found;
  });

parityTest('pageAwaitsRederive observes marked existing pages but not unmarked missing or other-table identities',
  { methods: ['pageAwaitsRederive'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const a = await put(engine, 'notes/rederive');
    const b = await put(engine, 'notes/rederive', 'other');
    expect(await engine.pageAwaitsRederive(a.id)).toBe(false);
    const mark = { table: 'pages' as const, ids: [String(a.id), '2147483647'], sourceId: 'default',
      requestId: null, reason: 'A2 reader fixture', hiddenNow: [] };
    if (backend === 'rust') await native(engine).markNeedsRederive(mark);
    else await engine.markNeedsRederive(mark.table, mark.ids, mark.sourceId, mark.requestId, mark.reason, mark.hiddenNow);
    const values = [await engine.pageAwaitsRederive(a.id), await engine.pageAwaitsRederive(b.id),
      await engine.pageAwaitsRederive(2147483647)];
    expect(values).toEqual([true, false, false]);
    return values;
  });

parityTest('readWriteAttributionNames returns positive stored request ids and agent labels through the public reader',
  { methods: ['readWriteAttributionNames'] }, async (engine, backend) => {
    const page = await put(engine, 'notes/request');
    const source = await engine.readSourceIncarnation('default');
    expect(source).not.toBeNull();
    const args = { principalKind: 'local_cli', principalId: WRITER, requestId: REQUEST, operation: 'put_page',
      sourceId: 'default', sourceIncarnation: source!.incarnation, pageId: page.id, slug: page.slug,
      worktreeId: null, topologyGeneration: null, digest: 'A2-request-fixture', intent: {},
      authority: { agentLabel: 'Fixture agent' }, intentBytes: 0, terminalReservation: 1024, targetKind: 'page',
      protocolVersion: 1, admitterVersion: 'fixture', admitterHostId: null, counterKeys: [], clientRequestId: null,
      state: 'queued' as const, deferredRefreshId: null };
    const inserted = backend === 'rust' ? await native(engine).insertWriteRequest(args) : await engine.insertWriteRequest(args);
    expect(inserted.id).toBeString();
    const found = await engine.readWriteAttributionNames({ requestIds: [inserted.id, MISSING, inserted.id],
      oauthClientIds: [], legacyTokenIds: [], localWriterIds: [] });
    expect(found).toEqual({ requests: [{ id: inserted.id, operation: 'put_page', completed_at: null, agent_label: 'Fixture agent' }],
      clients: [], tokens: [], writers: [] });
    return { ...found, requests: found.requests.map(r => ({ ...r, id: 'validated-request-id' })) };
  });

// These are not equality cases: both SQL engines retain a populated cache; Rust must name its loss.
// Separate backend tests keep all positive controls observable even when Rust's before-state fails.
for (const backend of ['pglite', 'postgres', 'rust'] as const) {
  if (backend === 'postgres' && !testBackends().includes('postgres')) continue;
  if (backend === 'rust' && process.env.GBRAIN_TEST_RUST_ARM !== '1') continue;
  test(`readPageViewDigest populated SQL control or exact no-cache refusal [${backend}]`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const e = arm.engine, page = await put(e, 'notes/digest-read');
    const key = { pageId: page.id, revision: 'r1', view: 'read' as const, audience: 'trusted' };
    const digest = { total_bytes: 9, total_lines: 1, sha256: null };
    if (backend === 'rust') {
      const before = await e.getPage(page.slug, { sourceId: 'default' });
      await expect(e.readPageViewDigest(key)).rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'page_body',
        detail: 'member=readPageViewDigest capability=page_body outcome=none written=nothing' });
      expect(await e.getPage(page.slug, { sourceId: 'default' })).toEqual(before);
    } else {
      expect(await e.readPageViewDigest(key)).toBeNull();
      await e.writePageViewDigest(key, digest);
      expect(await e.readPageViewDigest(key)).toEqual(digest);
      expect(await e.readPageViewDigest({ ...key, audience: 'remote' })).toBeNull();
      expect(await e.readPageViewDigest({ ...key, view: 'markdown' })).toBeNull();
    }
  });
  test(`writePageViewDigest populated SQL overwrite and revision eviction or exact refusal [${backend}]`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const e = arm.engine, page = await put(e, 'notes/digest-write');
    const key = { pageId: page.id, revision: 'r1', view: 'markdown' as const, audience: 'trusted' };
    const digest = { total_bytes: 9, total_lines: 1, sha256: 'a'.repeat(64) };
    if (backend === 'rust') {
      const before = await e.getPage(page.slug, { sourceId: 'default' });
      await expect(e.writePageViewDigest(key, digest)).rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'page_body',
        detail: 'member=writePageViewDigest capability=page_body outcome=none written=nothing' });
      expect(await e.getPage(page.slug, { sourceId: 'default' })).toEqual(before);
    } else {
      await e.writePageViewDigest(key, digest);
      await e.writePageViewDigest(key, { ...digest, total_lines: 2 });
      expect(await e.readPageViewDigest(key)).toEqual({ ...digest, total_lines: 2 });
      await e.writePageViewDigest({ ...key, revision: 'r2' }, digest);
      expect(await e.readPageViewDigest(key)).toBeNull();
      expect(await e.readPageViewDigest({ ...key, revision: 'r2' })).toEqual(digest);
    }
  });
}
