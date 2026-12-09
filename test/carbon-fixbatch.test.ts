/**
 * Carbon review fix batch (PR 11321): the six MUST findings, each with the reviewer's repro shape. Every test is
 * fail-first: red on 8fadd19c64, green with the fix, on PGLite and Postgres, and each fix has an isolated revert
 * check (revert only that fix, only its test goes red).
 *
 * MUST 1: get_page body:'none' on a segmented forced-cut page withholds a tail digest whose hidden citation opens
 *   before the tail window — the append channel's own walk-back rule (segmentedRegionTail), so a read-side digest
 *   and an append precondition never disagree.
 * MUST 2: the digest guard uses the caller's full read policy — a token min_trust floor, a re-derivation hold and
 *   trust.read_policy='filter' withhold the digest exactly as the caller's own get_page of the cited page refuses.
 * MUST 3: the segmented citation scan classifies a cut line whose dash is optional and whose year is cut mid-way
 *   (the TIMELINE_LINE_CUT_RE shape), so a `within` edit cannot commit over a hidden citation it never classified.
 * MUST 4: a citation's target resolves as the link extractor does — page-relative markdown links, [[wikilinks]],
 *   mixed-case slugs — so a hidden summary neither shows in an edit diff nor matches old_text.
 * MUST 5: a receipt's diff is served unchanged (master's bytes) to the owner after the page changed; only a caller
 *   a cited page is hidden from is blanked.
 * MUST 6: the citation guard judges by the caller's read policy (a granted reader and the restricted-reads owner
 *   edit pages their own reads admit), and its 512-source bound applies only where it guards a caller who may be
 *   hidden from — the owner with no trust floor gets master's outcome.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { prepareSegmentedBody, stringRegion } from '../src/core/page-body/ingest.ts';
import { applySegmentedBody } from '../src/core/persistence/segmented-apply.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const MiB = 1024 * 1024;
const CITED = 'notes/hidden-citation';

let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  if (pgliteEngine) { await disposePersistenceConsumer(pgliteEngine); await pgliteEngine.disconnect(); }
});

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[]; minTrust?: string; privatePages?: { mode: 'granted_sources'; sources: string[] } };

async function memberAuth(id: string, extra: Partial<Auth> = {}): Promise<Auth> {
  const minted = await mintLegacyToken(engine, { name: `fixbatch-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], ...extra };
}

async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('pages.segmented_storage', 'on');
  for (const id of ['fix-owner', 'fix-member', 'fix-reader', 'fix-granted']) await addMember(engine, id);
  await setOwner(engine, 'fix-owner');
  __resetPrivateVisibilityCacheForTests();
  await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
}

async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  if (kind === 'postgres') {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    try { await setup(); await run(); } finally { await isolated.close(); }
  } else {
    engine = pgliteEngine;
    await resetPgliteState(pgliteEngine);
    await setup();
    await run();
  }
}

const remoteCtx = (auth: Auth) => ({ remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;

async function call(auth: Auth, name: string, params: Record<string, unknown>): Promise<{ isError: boolean; code: unknown; body: Record<string, unknown> }> {
  const out = await dispatchToolCall(engine, name, params, remoteCtx(auth));
  const body = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  return { isError: out.isError === true, code: body.code, body };
}

async function tailSha(auth: Auth, slug: string): Promise<unknown> {
  const out = await call(auth, 'get_page', { slug, body: 'none' });
  expect(out.isError).toBe(false);
  return (out.body.size as Record<string, unknown> | undefined)?.tail_sha256;
}

/** A segmented page whose truth is one giant citation line, cut by force at 4096 bytes: the citation's bullet opens before the tail window. */
async function forcedCutPage(slug: string, bullet: string, pad: number): Promise<void> {
  const truth = `Intro line\n${bullet}${'q'.repeat(pad)}`;
  const meta = { type: 'note', title: slug, frontmatter: {} };
  const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
    truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
    declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
    chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
  await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
}

/** A segmented page cut by force whose citation line sits inside the last 4096 bytes (the reviewer's MUST 2 shape). */
async function forcedCutPageTailCited(slug: string, bullet: string): Promise<void> {
  const truth = `Intro line\n${'q'.repeat(MiB + 8192 - Buffer.byteLength(bullet) - 66)}\n${bullet}\n${'q'.repeat(64)}`;
  const meta = { type: 'note', title: slug, frontmatter: {} };
  const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
    truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
    declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
    chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
  await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
}

for (const kind of testBackends()) {
  describe(`carbon fix batch (${kind})`, () => {

    test(`get_page body:'none' withholds a forced-cut tail digest whose hidden citation opens before the window (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's MUST 1 repro: the append channel already withholds (the walk-back rule); the read channel
        // scanned only the tail rows and served a digest of hidden citation bytes.
        const member = await memberAuth('fix-member');
        const slug = 'notes/forced-cut-read';
        const bullet = `- **2025-06-18** | ${CITED} — hidden-summary `;
        await forcedCutPage(slug, bullet, MiB + 8192 - Buffer.byteLength(bullet));
        const append = await call(member, 'append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: randomUUID() });
        expect([append.isError, append.code]).toEqual([true, 'tail_changed']);
        expect(JSON.parse(String(append.body.detail)).current_tail_sha256).toBeNull();
        expect(await tailSha(member, slug)).toBeUndefined();
      });
    }, 180_000);

    test(`the digest guard uses the full read policy: floors, re-derivation holds and the filter policy withhold it (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        // Control: no restriction — the member reads the cited page and keeps the digest on both shapes.
        const control = 'notes/src-control';
        await engine.putPage(control, { type: 'note', title: 'Control', compiled_truth: 'Visible content.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        const controlBullet = `- **2025-06-18** | ${control} — control-summary `;
        await engine.putPage('notes/parent-inline-control', { type: 'note', title: 'Control parent', timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}${controlBullet}\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
        await forcedCutPageTailCited('notes/parent-seg-control', controlBullet);
        expect(String(await tailSha(member, 'notes/parent-inline-control'))).toMatch(/^[0-9a-f]{64}$/);
        expect(String(await tailSha(member, 'notes/parent-seg-control'))).toMatch(/^[0-9a-f]{64}$/);
        for (const restriction of ['token-floor', 'rederive', 'filter'] as const) {
          // The token-floor restriction reads through a floored credential (its AuthInfo carries the floor, as token
          // verification stamps it); the other restrictions read through the unfloored one. The floor is 'unknown' and
          // the cited page sits below it, so the parent pages ('unknown', as a test write stores) still pass it.
          const reader = restriction === 'token-floor' ? await memberAuth('fix-member', { minTrust: 'unknown' }) : member;
          const cited = `notes/src-${restriction}`;
          // The read policy admits the member; only the restriction hides the cited page from it.
          await engine.putPage(cited, { type: 'note', title: `Src ${restriction}`, compiled_truth: 'Restricted content.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
          if (restriction === 'token-floor') {
            await engine.executeRaw(`UPDATE access_tokens SET min_trust='unknown' WHERE id=$1::uuid`, [reader.principal.id]);
            await engine.executeRaw(`UPDATE pages SET trust_tier='external_untrusted' WHERE source_id='default' AND slug=$1`, [cited]);
          } else if (restriction === 'rederive') {
            const pageId = (await engine.readPageSnapshot(cited, { sourceId: 'default' }))!.page.id;
            await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1::text, 'default', 'synthetic test hold')`, [String(pageId)]);
          } else {
            await engine.setConfig('trust.read_policy', 'filter');
            await engine.executeRaw(`UPDATE pages SET trust_tier='external_untrusted' WHERE source_id='default' AND slug=$1`, [cited]);
          }
          const bullet = `- **2025-06-18** | ${cited} — ${restriction}-summary `;
          await engine.putPage(`notes/parent-inline-${restriction}`, { type: 'note', title: `Parent ${restriction}`, timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}${bullet}\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
          await forcedCutPageTailCited(`notes/parent-seg-${restriction}`, bullet);
          // The member's own get_page of the cited page refuses exactly like a missing page.
          const refused = await call(reader, 'get_page', { slug: cited });
          expect([refused.isError, refused.code, restriction]).toEqual([true, 'page_not_found', restriction]);
          // So neither parent shape may grade a digest of the tail citing it.
          expect(await tailSha(reader, `notes/parent-inline-${restriction}`)).toBeUndefined();
          expect(await tailSha(reader, `notes/parent-seg-${restriction}`)).toBeUndefined();
          if (restriction === 'token-floor') {
            await engine.executeRaw(`UPDATE access_tokens SET min_trust=NULL WHERE id=$1::uuid`, [reader.principal.id]);
          } else if (restriction === 'rederive') {
            const pageId = (await engine.readPageSnapshot(cited, { sourceId: 'default' }))!.page.id;
            await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1::text`, [String(pageId)]);
          } else {
            await engine.setConfig('trust.read_policy', 'label');
          }
        }
      });
    }, 300_000);

    test(`a segmented scan classifies a cut citation line with no dash or a cut year (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const canaries = [
          ['dashless', ' '.repeat(4081) + `**2024-01-01** | ${CITED} — TOP_SECRET_DASHLESS_CANARY `],
          ['dashed', ' '.repeat(4090) + `- **2024-01-01** | ${CITED} — TOP_SECRET_DASHED_CANARY `],
        ] as const;
        for (const [name, line] of canaries) {
          const slug = `notes/cut-${name}`;
          const truth = `Intro line\n${line}${'x'.repeat(300_000)}`;
          const meta = { type: 'note', title: slug, frontmatter: {} };
          const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
            truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
            declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
            chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
          await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
          const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
          const edit = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
          expect([edit.isError, edit.code, name]).toEqual([true, 'edit_protected_span', name]);
        }
      });
    }, 300_000);

    test(`a citation's target resolves like a link: page-relative hrefs, wikilinks and mixed case (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's MUST 4 repro: three citation shapes, each pointing at a private page through a name the
        // old resolution never found, so the hidden summary showed in plaintext and matched old_text.
        await engine.putPage('teams/eng/notes/rel-private', { type: 'note', title: 'Rel', compiled_truth: 'REL private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        await engine.putPage('notes/cited-private', { type: 'note', title: 'Mixed', compiled_truth: 'MIXED private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        const revisionCited = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
        await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default', expectedRevision: revisionCited });
        const truth = [
          `**2025-06-18** | [Rel](notes/rel-private.md) — REL_MD_SECRET_CANARY`,
          `**2025-06-18** | [[${CITED}]] — WIKILINK_SECRET_CANARY`,
          `**2025-06-18** | Notes/Cited-Private — MIXED_CASE_SECRET_CANARY`,
        ].join('\n');
        await engine.putPage('teams/eng/parent', { type: 'note', title: 'Parent', timeline: '', compiled_truth: `Intro line.\n${truth}`, frontmatter: {} }, { sourceId: 'default' });
        const member = await memberAuth('fix-member');
        // None of the hidden summaries matches as old_text: each citation block is zero-view for this writer.
        for (const canary of ['REL_MD_SECRET_CANARY', 'WIKILINK_SECRET_CANARY', 'MIXED_CASE_SECRET_CANARY']) {
          const revision = (await engine.readPageSnapshot('teams/eng/parent', { sourceId: 'default' }))!.revision;
          const probe = await call(member, 'edit_page', { slug: 'teams/eng/parent', expected_revision: revision, edits: [{ old_text: canary, new_text: 'guessed' }], request_id: randomUUID() });
          expect([probe.isError, probe.code, canary]).toEqual([true, 'edit_no_match', canary]);
        }
        // A committed edit's receipt diff never quotes them either.
        const revision = (await engine.readPageSnapshot('teams/eng/parent', { sourceId: 'default' }))!.revision;
        const committed = await call(member, 'edit_page', { slug: 'teams/eng/parent', expected_revision: revision, edits: [{ old_text: 'Intro line.', new_text: 'Intro line edited.' }], request_id: randomUUID() });
        expect([committed.isError, 'commit']).toEqual([false, 'commit']);
        const receipt = await call(member, 'get_write_request', { request_id: String(committed.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).not.toContain('SECRET_CANARY');
      });
    }, 180_000);

    test(`the owner's receipt diff after a later edit is master's real diff, not blanked (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's MUST 5 repro: two edits on a citation-free page; the first receipt's diff was blanked whole
        // because the page row now names the second request. Master serves the real diff; so must this.
        const owner = await memberAuth('fix-owner');
        await engine.putPage('notes/plain', { type: 'note', title: 'Plain', timeline: '', compiled_truth: '- Milk\n- Eggs', frontmatter: {} }, { sourceId: 'default' });
        const revision1 = (await engine.readPageSnapshot('notes/plain', { sourceId: 'default' }))!.revision;
        const first = await call(owner, 'edit_page', { slug: 'notes/plain', expected_revision: revision1, edits: [{ old_text: '- Milk', new_text: '- Milk\n- Bread' }], request_id: randomUUID() });
        expect(first.isError).toBe(false);
        const revision2 = (await engine.readPageSnapshot('notes/plain', { sourceId: 'default' }))!.revision;
        const second = await call(owner, 'edit_page', { slug: 'notes/plain', expected_revision: revision2, edits: [{ old_text: '- Eggs', new_text: '- Eggs\n- Butter' }], request_id: randomUUID() });
        expect(second.isError).toBe(false);
        const receipt = await call(owner, 'get_write_request', { request_id: String(first.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).toBe(MASTER_PLAIN_DIFF);
      });
    }, 180_000);

    test(`the citation guard judges by the caller's read policy and bounds only hidable callers (${kind})`, async () => {
      await fixture(kind, async () => {
        // (i) A granted reader: the read policy admits the implicitly private cited page (visibility: private
        // naming no readers — a page only a granted_sources key reads), so its parent is editable and its digest
        // gradable — master's outcomes.
        const granted = await memberAuth('fix-granted', { privatePages: { mode: 'granted_sources', sources: ['default'] } });
        await engine.executeRaw(`UPDATE access_tokens SET private_pages='granted_sources' WHERE id=$1::uuid`, [granted.principal.id]);
        await engine.putPage('notes/priv-cited', { type: 'note', title: 'Priv', compiled_truth: 'Private cited content.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
        await engine.putPage('notes/priv-parent', { type: 'note', title: 'Priv parent', timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}**2025-06-18** | notes/priv-cited — granted-summary\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
        const readable = await call(granted, 'get_page', { slug: 'notes/priv-cited' });
        expect(readable.isError).toBe(false);
        const digest = await tailSha(granted, 'notes/priv-parent');
        expect(String(digest)).toMatch(/^[0-9a-f]{64}$/);
        const appended = await call(granted, 'append_page', { slug: 'notes/priv-parent', text: 'granted append', region: 'truth', expected_tail_sha256: digest, request_id: randomUUID() });
        expect([appended.isError, 'granted append']).toEqual([false, 'granted append']);
        const privRevision = (await engine.readPageSnapshot('notes/priv-parent', { sourceId: 'default' }))!.revision;
        const privEdit = await call(granted, 'edit_page', { slug: 'notes/priv-parent', expected_revision: privRevision, edits: [{ old_text: 'granted-summary', new_text: 'granted-summary edited' }], request_id: randomUUID() });
        expect([privEdit.isError, 'granted edit']).toEqual([false, 'granted edit']);
        // (ii) The owner under owner_reads_restricted: it reads a page no readers list names it on, and edits a
        // parent citing it — master's outcomes again.
        await engine.setConfig('access.owner_reads_restricted', '1');
        __resetPrivateVisibilityCacheForTests();
        await engine.putPage('notes/reader-only', { type: 'note', title: 'Reader only', compiled_truth: 'Reader-only content.', timeline: '', frontmatter: { readable_by: ['fix-reader'] } }, { sourceId: 'default' });
        await engine.putPage('notes/reader-only-parent', { type: 'note', title: 'Reader-only parent', timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}**2025-06-18** | notes/reader-only — owner-summary\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
        const owner = await memberAuth('fix-owner');
        const ownerRead = await call(owner, 'get_page', { slug: 'notes/reader-only' });
        expect(ownerRead.isError).toBe(false);
        const ownerRevision = (await engine.readPageSnapshot('notes/reader-only-parent', { sourceId: 'default' }))!.revision;
        const ownerEdit = await call(owner, 'edit_page', { slug: 'notes/reader-only-parent', expected_revision: ownerRevision, edits: [{ old_text: 'owner-summary', new_text: 'owner-summary edited' }], request_id: randomUUID() });
        expect([ownerEdit.isError, 'owner edit']).toEqual([false, 'owner edit']);
        await engine.setConfig('access.owner_reads_restricted', '0');
        // (iii) The owner's edit on a page citing more than 512 distinct pages: master's outcome, no bound.
        const many = Array.from({ length: 513 }, (_, i) => `notes/dangling-${i}`);
        await engine.putPage('notes/many-citations', { type: 'note', title: 'Many', timeline: '', compiled_truth: `Intro line.\n${many.map(slug => `**2025-06-18** | ${slug} — dangling-summary`).join('\n')}`, frontmatter: {} }, { sourceId: 'default' });
        const manyRevision = (await engine.readPageSnapshot('notes/many-citations', { sourceId: 'default' }))!.revision;
        const manyEdit = await call(owner, 'edit_page', { slug: 'notes/many-citations', expected_revision: manyRevision, edits: [{ old_text: 'Intro line.', new_text: 'Intro line edited.' }], request_id: randomUUID() });
        expect([manyEdit.isError, 'owner 513 citations']).toEqual([false, 'owner 513 citations']);
      });
    }, 300_000);
  });
}

/** Master's diff for the MUST 5 repro, byte-exact: pinned from a run of master d2a98f77cf (the PR's Testing
 * section records the master-against-fixed byte-identity run). */
export const MASTER_PLAIN_DIFF = '--- a/notes/plain.md\n+++ b/notes/plain.md\n@@ -4,4 +4,5 @@\n ---\n \n - Milk\n+- Bread\n - Eggs\n';
