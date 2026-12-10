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
 *   Carbon r3: the separator oracle also admits a CN date cut through its day digits with no `日` (bolded or bare),
 *   so the cut walk seeds the source at the header's pipe instead of the summary's.
 * MUST 4: a citation's target resolves as the link extractor does — page-relative markdown links, [[wikilinks]],
 *   mixed-case slugs — so a hidden summary neither shows in an edit diff nor matches old_text. Carbon r3: the
 *   basename probe is case-insensitive and uncapped, so a mixed-case href tail finds its stored lowercase slug and
 *   no crowd of public same-basename pages pushes a private target past a LIMIT.
 * MUST 5: a receipt's diff is served unchanged (master's bytes) to the owner after the page changed; only a caller
 *   a cited page is hidden from is blanked.
 * MUST 6: the citation guard judges by the caller's read policy (a granted reader and the restricted-reads owner
 *   edit pages their own reads admit), and its 512-source bound applies only where it guards a caller who may be
 *   hidden from — the owner with no trust floor gets master's outcome. Carbon r3: the receipt part's edit reaches
 *   the cited tail bullet, so the stored diff really quotes the citation.
 * MUST A (carbon r3/r4): a stale receipt over plain indented markdown serves master's real diff to a caller no
 *   citation is hidden from — the mid-block blank fires only on that caller's own hidden-citation signal,
 *   including one the receipt's base body (the edit's archived preimage) still names; a segmented base streams
 *   from its archived generation, so the same holds on segmented pages and a revoked reader stays blanked.
 * MUST B (carbon r3): a stored on_behalf_of writer's read policy mirrors its own reads exactly — a multi-entry
 *   audience reads by intersection, a guest audience keeps no private-pages grant, and a labelled-only credential
 *   writing for another member keeps its own restriction.
 * Carbon r4: the separator oracle's whitespace is the line grammar's own `\s*` (NBSP and ideographic-space cuts),
 *   and the cut and separator oracles answer on the head's collapsed text — one pass on any indent, before or
 *   after the dash, where an uncollapsed refusing head split the runs superlinearly past the prepare budget.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { recordSlugLineAlias } from '../src/core/page-state/rename-alias.ts';
import { authorizePageVisibility, writerReadPolicy, writerReadPolicyForReads } from '../src/core/persistence/page-visibility.ts';
import { renderWriterReadPolicy } from '../src/core/engine-sql/remote-links.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { setMemberLabelledOnly } from '../src/core/access/labelled-only.ts';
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

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[]; minTrust?: string; privatePages?: { mode: 'granted_sources'; sources: string[] }; mayActFor?: string[] };

async function memberAuth(id: string, extra: Partial<Auth> = {}, mayActFor?: string[]): Promise<Auth> {
  const minted = await mintLegacyToken(engine, { name: `fixbatch-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id, ...(mayActFor ? { mayActFor } : {}) });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], ...(mayActFor ? { mayActFor } : {}), ...extra };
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

/** `call` carrying an on_behalf_of audience (the request-level _meta channel), as a shared agent's write reads. */
async function callAs(auth: Auth, audience: readonly string[], name: string, params: Record<string, unknown>): Promise<{ isError: boolean; code: unknown; body: Record<string, unknown> }> {
  const ctx = { ...(remoteCtx(auth) as Record<string, unknown>), onBehalfOf: { requestMeta: { on_behalf_of: audience } } };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  const body = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  return { isError: out.isError === true, code: body.code, body };
}

/** Every "this call is for someone else" form the dispatch resolves (carbon r7 MUST 2): the on_behalf_of channels
 * (header and request meta), an enforced member, a declared room and an attested actor. */
type Form = { onBehalfOf?: { header?: string; requestMeta?: { on_behalf_of: readonly string[] } }; enforcedMember?: true; room?: { header: string }; actor?: { header: string } };

async function callForm(auth: Auth, name: string, params: Record<string, unknown>, form: Form = {}): Promise<{ isError: boolean; code: unknown; body: Record<string, unknown> }> {
  const ctx = { ...(remoteCtx(auth) as Record<string, unknown>), ...form };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  const body = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  return { isError: out.isError === true, code: body.code, body };
}

/** The tail digest a get_page body:'none' serves to `slug` under one on-behalf-of form. */
async function tailShaForm(auth: Auth, form: Form, slug: string): Promise<unknown> {
  const out = await callForm(auth, 'get_page', { slug, body: 'none' }, form);
  expect(out.isError).toBe(false);
  return (out.body.size as Record<string, unknown> | undefined)?.tail_sha256;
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
          ['hyphen-year', ' '.repeat(4089) + `**2024-01-01** | ${CITED} — CANARY_HYPHEN_YEAR `],
          ['hyphen-month', ' '.repeat(4086) + `**2024-01-01** | ${CITED} — CANARY_HYPHEN_MONTH `],
          ['dashed-hyphen', ' '.repeat(4087) + `- **2024-01-01** | ${CITED} — CANARY_DASHED_HYPHEN `],
          ['open-stars', ' '.repeat(4094) + `**2024-01-01** | ${CITED} — CANARY_OPEN_STARS `],
          ['dash-stars', ' '.repeat(4092) + `- **2024-01-01** | ${CITED} — CANARY_DASH_STARS `],
          ['spaces-only', ' '.repeat(4096) + `- **2024-01-01** | ${CITED} — CANARY_4096_SPACES `],
          ['cn-stars', ' '.repeat(4094) + `**2024年1月2日** | ${CITED} — CANARY_CN_STARS `],
          ['cn-no-ri', ' '.repeat(4080) + `- **2024年1月2** | ${CITED} — CN_NO_RI_CANARY | notes/public — ok `],
          // MUST 3 (carbon r4): the separator oracle's whitespace is the line grammar's `\s*` — an NBSP or an
          // ideographic space after the pipe completes the header; an ASCII-only class jumped to the summary's pipe.
          ['en-nbsp-4096', ' '.repeat(4077) + `- **2024-01-01** |\u00a0${CITED} — EN_NBSP_4096_CANARY | notes/public — ok `],
          ['cn-fwsp-pipe', ' '.repeat(4079) + `- **2024年1月2** |\u3000${CITED} — CN_FWSP_PIPE_CANARY | notes/public — ok `],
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
        // All nine link shapes the carbon r2 reviewer listed, each with its own canary.
        const shapes = [
          ['[[notes/cited-private.md]]', 'WIKILINK_MD_TAIL_CANARY'],
          ['[[notes/cited-private.md|Hidden]]', 'WIKILINK_MD_PIPE_CANARY'],
          ['[[default:notes/cited-private]]', 'WIKILINK_QUALIFIED_CANARY'],
          ['[Rel](<notes/rel-private.md>)', 'ANGLE_BRACKET_CANARY'],
          ['[Priv](Notes/Cited-Private.md)', 'MIXED_CASE_MD_CANARY'],
          ['[Rel](notes/rel-private.MD)', 'UPPER_MD_CANARY'],
          ['[Priv](/notes/cited-private.MD)', 'ABSOLUTE_UPPER_MD_CANARY'],
          ['[Priv](./cited-private.MD)', 'SAMEDIR_UPPER_MD_CANARY'],
          ['[Rel](notes/rel-private.md?v=1)', 'QUERY_STRING_CANARY'],
        ] as const;
        await engine.putPage('teams/eng/cited-private', { type: 'note', title: 'Same-dir', compiled_truth: 'SAME-DIR private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        const truth = [
          `**2025-06-18** | [Rel](notes/rel-private.md) — REL_MD_SECRET_CANARY`,
          `**2025-06-18** | [[${CITED}]] — WIKILINK_SECRET_CANARY`,
          `**2025-06-18** | Notes/Cited-Private — MIXED_CASE_SECRET_CANARY`,
          ...shapes.map(([shape, canary]) => `**2025-06-18** | ${shape} — ${canary}`),
        ].join('\n');
        await engine.putPage('teams/eng/parent', { type: 'note', title: 'Parent', timeline: '', compiled_truth: `Intro line.\n${truth}`, frontmatter: {} }, { sourceId: 'default' });
        const member = await memberAuth('fix-member');
        // None of the hidden summaries matches as old_text: each citation block is zero-view for this writer.
        const canaries = ['REL_MD_SECRET_CANARY', 'WIKILINK_SECRET_CANARY', 'MIXED_CASE_SECRET_CANARY',
          ...shapes.map(([, canary]) => canary)];
        for (const canary of canaries) {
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

    test(`a citation's mixed-case basename resolves and no crowd of public pages pushes its target out (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's MUST 4 residuals (carbon r3): the basename probe ran case-sensitively with LIMIT 8, so a
        // mixed-case href tail never matched its stored lowercase slug, and public same-basename pages pushed a
        // private target past the cap. Each dropped the private citation from the guard, so its summary matched
        // old_text and committed. The link extractor resolves both shapes; the citation target must too.
        await engine.putPage('teams/eng/notes/rel-case-only', { type: 'note', title: 'Rel case', compiled_truth: 'REL_CASE private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        for (let i = 0; i < 20; i++) {
          await engine.putPage(`pub-${i}/lim-target`, { type: 'note', title: 'Lim', compiled_truth: `Public lim target ${i}.`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
        }
        // Created after the crowd: with the old capped, unordered probe the private target lands past the cut.
        await engine.putPage('teams/eng/notes/lim-target', { type: 'note', title: 'Lim private', compiled_truth: 'LIM_TARGET private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        await engine.putPage('teams/eng/parent-rel-case', { type: 'note', title: 'Parent rel case', timeline: '', compiled_truth: [
          `**2025-06-18** | [Rel](notes/Rel-Case-Only.md) — MIXED_REL_FILENAME_CANARY`,
          `**2025-06-18** | [Rel](notes/lim-target.md) — LIMIT8_REL_CANARY`,
        ].join('\n'), frontmatter: {} }, { sourceId: 'default' });
        const member = await memberAuth('fix-member');
        for (const canary of ['MIXED_REL_FILENAME_CANARY', 'LIMIT8_REL_CANARY']) {
          const revision = (await engine.readPageSnapshot('teams/eng/parent-rel-case', { sourceId: 'default' }))!.revision;
          const probe = await call(member, 'edit_page', { slug: 'teams/eng/parent-rel-case', expected_revision: revision, edits: [{ old_text: canary, new_text: 'guessed' }], request_id: randomUUID() });
          expect([probe.isError, probe.code, canary]).toEqual([true, 'edit_no_match', canary]);
        }
        // A committed edit's receipt diff never quotes them either.
        const revision = (await engine.readPageSnapshot('teams/eng/parent-rel-case', { sourceId: 'default' }))!.revision;
        const committed = await call(member, 'edit_page', { slug: 'teams/eng/parent-rel-case', expected_revision: revision, edits: [{ old_text: 'Parent rel case', new_text: 'Parent rel case v2' }], request_id: randomUUID() });
        expect([committed.isError, 'commit']).toEqual([false, 'commit']);
        const receipt = await call(member, 'get_write_request', { request_id: String(committed.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).not.toContain('REL_FILENAME_CANARY');
        expect(diff).not.toContain('LIMIT8_REL_CANARY');
      });
    }, 180_000);

    test(`an owner's stale receipt over plain indented markdown is master's bytes, not blanked (MUST A) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's NEW MUST A repro (carbon r3): two owner edits on a citation-free page whose diff opens
        // on indented continuation lines with no bullet above them — the exact shape the mid-block rule was built
        // for. Master serves the first receipt's real diff after the second edit; only a caller a citation is
        // hidden from is blanked, and this caller is hidden from nothing: no citation in the diff, the stored
        // body or the receipt's base body names a page it cannot read.
        const owner = await memberAuth('fix-owner');
        await engine.putPage('notes/plain-indented', { type: 'note', title: 'Plain indented', timeline: '',
          compiled_truth: '# Shopping List\n\n## Hardware\n\n- Hammer\n  - Nails\n- Wrench\n', frontmatter: {} }, { sourceId: 'default' });
        const revision1 = (await engine.readPageSnapshot('notes/plain-indented', { sourceId: 'default' }))!.revision;
        const first = await call(owner, 'edit_page', { slug: 'notes/plain-indented', expected_revision: revision1, edits: [{ old_text: '  - Nails', new_text: '  - Screws' }], request_id: randomUUID() });
        expect(first.isError).toBe(false);
        const revision2 = (await engine.readPageSnapshot('notes/plain-indented', { sourceId: 'default' }))!.revision;
        const second = await call(owner, 'edit_page', { slug: 'notes/plain-indented', expected_revision: revision2, edits: [{ old_text: '# Shopping List', new_text: '# Weekend List' }], request_id: randomUUID() });
        expect(second.isError).toBe(false);
        const receipt = await call(owner, 'get_write_request', { request_id: String(first.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).toBe(MASTER_PLAIN_INDENTED_DIFF);
      });
    }, 180_000);

    test(`an owner's stale receipt over plain indented SEGMENTED markdown is master's bytes (MUST A) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's r4 repro: the same plain-indented shape on a segmented page. The archived base is a
        // generation reference, not a body copy, and it is scanned like the inline preimage: the owner of a
        // citation-free page keeps master's real diff after a later edit, instead of a whole-diff [hidden] blank.
        const owner = await memberAuth('fix-owner');
        const slug = 'notes/plain-seg-ind';
        const truth = `# Big List\n\n## Hardware\n\n- Hammer\n  - Nails\n- Wrench\n\n${'q'.repeat(1024 * 1024)}`;
        const meta = { type: 'note', title: 'Plain seg indented', frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision1 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const first = await call(owner, 'edit_page', { slug, expected_revision: revision1, edits: [{ old_text: '  - Nails', new_text: '  - Screws' }], within: { byte_start: 0, byte_end: 120 }, request_id: randomUUID() });
        expect(first.isError).toBe(false);
        const { startPersistenceConsumer, stopPersistenceConsumer } = await import('../src/core/persistence/service.ts');
        startPersistenceConsumer(engine, { engine: engine.kind === 'pglite' ? 'pglite' : 'postgres', embedding_disabled: true } as never);
        try {
          expect(await waitPublished(String(first.body.request_id))).toBe('committed');
          const revision2 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
          const second = await call(owner, 'edit_page', { slug, expected_revision: revision2, edits: [{ old_text: '# Big List', new_text: '# Huge List' }], within: { byte_start: 0, byte_end: 60 }, request_id: randomUUID() });
          expect(second.isError).toBe(false);
          expect(await waitPublished(String(second.body.request_id))).toBe('committed');
        } finally { await stopPersistenceConsumer(engine); }
        const receipt = await call(owner, 'get_write_request', { request_id: String(first.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).toBe(MASTER_SEG_PLAIN_INDENTED_DIFF);
      });
    }, 300_000);

    test(`a revoked reader's stale segmented receipt stays blanked over its archived base (MUST A) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The regression pair's other side: the base body the member's edit applied to named the cited page, and
        // the owner's later edit removed the whole block — the live body carries nothing, so the archived
        // segmented generation is the only place the citation still names it for this caller.
        const member = await memberAuth('fix-member');
        const cited = 'notes/seg-revocable';
        await engine.putPage(cited, { type: 'note', title: 'Seg revocable', compiled_truth: 'SEG revocable private.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        const slug = 'notes/seg-receipt-b';
        // The canary rides a CONTINUATION line inside the receipt hunk's 3-line context (  c2), not the bullet 5
        // lines up outside it: the hunk must really carry the bytes the archived base names, or the withheld-by
        // assertion below would pass even with the segmented base scan reverted (carbon r5's fail-first gap).
        const block = `- **2025-06-18** | ${cited} — SEG_MIDBLOCK_BULLET\n  c1\n  c2 SEG_MIDBLOCK_CANARY\n  c3\n\nFooter line`;
        const truth = `Intro\n\n${block}\n\n${'q'.repeat(1024 * 1024)}`;
        const meta = { type: 'note', title: 'Seg receipt b', frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision1 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const first = await call(member, 'edit_page', { slug, expected_revision: revision1, edits: [{ old_text: 'Footer line', new_text: 'Footer v2' }], within: { byte_start: 0, byte_end: 200 }, request_id: randomUUID() });
        expect(first.isError).toBe(false);
        const { startPersistenceConsumer, stopPersistenceConsumer } = await import('../src/core/persistence/service.ts');
        startPersistenceConsumer(engine, { engine: engine.kind === 'pglite' ? 'pglite' : 'postgres', embedding_disabled: true } as never);
        try {
          expect(await waitPublished(String(first.body.request_id))).toBe('committed');
          // Fail-first: before the revocation the member reads the cited page, so its receipt's stored diff
          // must carry the canary the hunk quotes — a gap here would let the reverted scan pass the assert below.
          const readableReceipt = await call(member, 'get_write_request', { request_id: String(first.body.request_id) });
          expect(readableReceipt.isError).toBe(false);
          expect(String((readableReceipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '')).toContain('SEG_MIDBLOCK_CANARY');
          const owner = await memberAuth('fix-owner');
          const revision2 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
          const second = await call(owner, 'edit_page', { slug, expected_revision: revision2, edits: [{ old_text: `${block.replace('Footer line', 'Footer v2')}`, new_text: 'Header\nFooter v2' }], within: { byte_start: 0, byte_end: 400 }, request_id: randomUUID() });
          expect(second.isError).toBe(false);
          expect(await waitPublished(String(second.body.request_id))).toBe('committed');
        } finally { await stopPersistenceConsumer(engine); }
        await setReaders(cited, ['fix-owner']);
        const receipt = await call(member, 'get_write_request', { request_id: String(first.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).not.toContain('SEG_MIDBLOCK_CANARY');
      });
    }, 300_000);

    test(`a writer's own citation cannot probe whether a slug exists (Capy) (${kind})`, async () => {
      await fixture(kind, async () => {
        // One target exists and is unreadable by the member; the other was never created. The member's own page
        // cites each, and the same probe edit (and the same tail-digest read) must answer identically for both,
        // or the citation block vanishing from the edit view names the unreadable slug as real. The stored
        // owner keeps master's result: its dangling citation stays exactly as its reads treat it.
        const member = await memberAuth('fix-member');
        const owner = await memberAuth('fix-owner');
        await engine.putPage('notes/probe-hidden', { type: 'note', title: 'Probe hidden', compiled_truth: 'PROBE hidden private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        for (const cited of ['notes/probe-hidden', 'notes/probe-missing'] as const) {
          const slug = cited.endsWith('hidden') ? 'notes/probe-page-a' : 'notes/probe-page-b';
          await engine.putPage(slug, { type: 'note', title: 'Probe page', timeline: '', compiled_truth: `My notes.\n- **2026-12-09** | ${cited} — probe-marker`, frontmatter: {} }, { sourceId: 'default' });
          const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
          const probe = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'probe-marker', new_text: 'guessed' }], request_id: randomUUID() });
          expect([probe.isError, probe.code, cited]).toEqual([true, 'edit_no_match', cited]);
          const tailSlug = cited.endsWith('hidden') ? 'notes/probe-tail-a' : 'notes/probe-tail-b';
          await engine.putPage(tailSlug, { type: 'note', title: 'Probe tail', timeline: '', compiled_truth: `Tail head.\n- **2026-12-09** | ${cited} — probe-tail`, frontmatter: {} }, { sourceId: 'default' });
          expect([await tailSha(member, tailSlug), cited]).toEqual([undefined, cited]);
        }
        const ownerRevision = (await engine.readPageSnapshot('notes/probe-page-b', { sourceId: 'default' }))!.revision;
        const ownerProbe = await call(owner, 'edit_page', { slug: 'notes/probe-page-b', expected_revision: ownerRevision, edits: [{ old_text: 'probe-marker', new_text: 'renamed' }], request_id: randomUUID() });
        expect(ownerProbe.isError).toBe(false);
        // The owner's tail digest of the dangling-cited tail stays graded: master's result, unchanged.
        expect(String(await tailSha(owner, 'notes/probe-tail-b'))).toMatch(/^[0-9a-f]{64}$/);
      });
    }, 180_000);

    test(`a missing cited slug and an unreadable one answer the same through every on-behalf-of form (carbon r7 MUST 2) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's repro: under onBehalfOf:{header:'fix-member'} the tail digest was withheld for the
        // unreadable notes/probe-hidden but served for the missing notes/probe-missing — the slug-existence
        // oracle. readAudienceOf read only ctx.onBehalfOf?.requestMeta?.on_behalf_of, a shape no dispatched
        // context carries, and ownerSpeaksForItselfOnRead re-derived the owner from the auth binding alone, so
        // every form left the owner's dangling-citation exception attached to the owner's credential. Each form
        // must answer through the caller-access record the dispatch established (and a declared room through the
        // context), so the digest never names whether an inaccessible slug exists.
        const owner = await memberAuth('fix-owner', {}, ['member:fix-member']);
        await addMember(engine, 'reader-example');
        await engine.putPage('notes/probe-r7-hidden', { type: 'note', title: 'Probe r7 hidden', compiled_truth: 'PROBE r7 hidden private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        const parent = (slug: string, cited: string) => engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Tail head.\n- **2026-12-09** | ${cited} — probe-r7`, frontmatter: {} }, { sourceId: 'default' });
        await parent('notes/probe-r7-parent-unreadable', 'notes/probe-r7-hidden');
        await parent('notes/probe-r7-parent-missing', 'notes/probe-r7-missing');
        // The attested form needs a member-less credential holding the attest right, and its actor linked to a member.
        const attestClient = await mintLegacyToken(engine, { name: `fixbatch-attest-${randomUUID().slice(0, 8)}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
        await linkMember(engine, 'fix-member', 'qm', 'U0R7ACTOR');
        const attestAuth = { token: attestClient.token, principal: { kind: 'legacy_token', id: attestClient.id }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'], attest: { system: 'qm', ops: ['get_page'], sources: null } } as unknown as Auth;
        const forms: Array<[string, Auth, Form]> = [
          ['the request-meta on_behalf_of audience', owner, { onBehalfOf: { requestMeta: { on_behalf_of: ['member:fix-member'] } } }],
          ['the X-Gbrain-On-Behalf-Of header audience', owner, { onBehalfOf: { header: 'member:fix-member' } }],
          ['an enforced member', owner, { enforcedMember: true }],
          ['a declared room', owner, { room: { header: 'member:fix-member' } }],
          ['an attested actor', attestAuth, { actor: { header: 'U0R7ACTOR' } }],
        ];
        for (const [label, auth, form] of forms) {
          expect([await tailShaForm(auth, form, 'notes/probe-r7-parent-missing'), label]).toEqual([undefined, label]);
          expect([await tailShaForm(auth, form, 'notes/probe-r7-parent-unreadable'), label]).toEqual([undefined, label]);
        }
        // The owner with no form keeps master's answer: its own reads already tell a missing page from an unreadable one.
        expect(String(await tailSha(owner, 'notes/probe-r7-parent-missing'))).toMatch(/^[0-9a-f]{64}$/);
      });
    }, 180_000);

    test(`a separator arriving on a later row never begins the source it seeds (carbon r8 MUST 1) (${kind})`, async () => {
      await fixture(kind, async () => {
        // Carbon r8 MUST 1: extendCut's later-row pipe arrival seeded the source with the bytes past the first
        // pipe, without carryStep's leading-separator strip — so a multi-character separator (`||`, `|—`, `|-`)
        // before a slashless restricted slug recorded `| top-secret`, a blob that resolves to nothing, and the
        // floorless remote owner's per-citation check never saw the real page. The source must seed past the
        // whole separator run, including one split across a row boundary while the source is still empty.
        const owner = await memberAuth('fix-owner');
        await addMember(engine, 'reader-example');
        await engine.putPage('top-secret', { type: 'note', title: 'Top secret', compiled_truth: 'TOP SECRET private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        const rowBytes = 1024 * 1024;
        const headCut = 4096;
        const bullet = 'p'.repeat(4028) + '- **2025-06-18** '; // ends at 4045; the 4096-char head cuts inside the filler past it
        const stage = async (slug: string, truth: string) => {
          const meta = { type: 'note', title: slug, frontmatter: {} };
          const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
            truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
            declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
            chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
          await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
          return (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        };
        const edit = (slug: string, revision: string) => call(owner, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        // The head cut opens the cut inside the bullet header; the row ends before any pipe, so the pipe — with
        // the rest of its separator — arrives on a later row and extendCut seeds the source.
        for (const [index, [separator, canary]] of [['||', 'SEP_PIPE_PIPE_CANARY'], ['|—', 'SEP_PIPE_DASH_CANARY'], ['|-', 'SEP_PIPE_HYPHEN_CANARY']].entries()) {
          const slug = `notes/sep-later-row-${index}`;
          const line = bullet
            + 'b'.repeat(headCut - bullet.length) // the head ends inside this filler
            + 'h'.repeat(rowBytes + 24 - headCut) // the row ends still before the pipe; the filler reaches 24 bytes into the next row
            + `${separator} top-secret — ${canary}` + 'q'.repeat(100);
          const truth = `Intro line\n${line}`;
          const snap = await stage(slug, truth);
          const rows = await engine.readManifest(snap.page.id!);
          expect(rows.map(row => [Number(row.byteStart), row.byteLen])).toEqual([[0, 11], [11, rowBytes], [11 + rowBytes, Buffer.byteLength(truth) - 11 - rowBytes]]);
          expect(truth.indexOf('|')).toBeGreaterThan(11 + rowBytes); // the pipe really arrives on a later row
          const ownerEdit = await edit(slug, snap.revision);
          expect([ownerEdit.isError, ownerEdit.code, canary]).toEqual([true, 'edit_protected_span', canary]);
        }
        // The separator's first pipe is the second line-row's final byte; its rest opens the next row while the
        // source is still empty. Both halves must strip: the seeding leaves nothing, and the next row's leading
        // separator bytes never begin the source.
        {
          const line = bullet
            + 'b'.repeat(headCut - bullet.length)
            + 'h'.repeat(2 * rowBytes - 1 - headCut) // the filler reaches the second line-row's final byte
            + '|' // that final byte, the separator's first pipe
            + '| top-secret — SEP_SPLIT_CANARY' + 'q'.repeat(100);
          const truth = `Intro line\n${line}`;
          const snap = await stage('notes/sep-split-row', truth);
          const rows = await engine.readManifest(snap.page.id!);
          expect(rows.map(row => [Number(row.byteStart), row.byteLen])).toEqual([[0, 11], [11, rowBytes], [11 + rowBytes, rowBytes], [11 + 2 * rowBytes, Buffer.byteLength(truth) - 11 - 2 * rowBytes]]);
          const pipeJs = truth.indexOf('|'); // all bytes before it are ASCII, so the index is its truth byte
          expect(pipeJs).toBe(11 + 2 * rowBytes - 1); // the second line-row's final byte
          expect(truth.charCodeAt(pipeJs + 1)).toBe('|'.charCodeAt(0)); // the separator's rest opens the next row
          const ownerEdit = await edit('notes/sep-split-row', snap.revision);
          expect([ownerEdit.isError, ownerEdit.code]).toEqual([true, 'edit_protected_span']);
        }
      });
    }, 600_000);

    test(`a bare alias of a hidden page is a citation, never a label (Capy 01M9G10Y20CPJ7P8C9703J1GZS) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The bare-name label rule answered '' for any bare word no pages row matched — but a rename alias
        // (slug_aliases) is not a pages row: a citation of `old-name` whose canonical page is hidden resolved to a
        // label, so the hidden citation was neither masked from the edit view, nor withheld from the append tail,
        // nor blanked in the receipt's diff. A bare word is a label only when neither a live page nor an alias
        // resolves it.
        const member = await memberAuth('fix-member');
        await addMember(engine, 'reader-example');
        await engine.putPage('notes/alias-hidden', { type: 'note', title: 'Alias hidden', compiled_truth: 'ALIAS hidden private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        await recordSlugLineAlias(engine, 'default', 'old-name', 'notes/alias-hidden');
        const slug = 'notes/alias-parent';
        const line = '- **2026-12-10** | old-name — ALIAS_CANARY';
        await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n${line}\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
        // The edit view masks the citation: an edit over the citing line matches nothing.
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const over = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: line, new_text: '' }], request_id: randomUUID() });
        expect([over.isError, over.code]).toEqual([true, 'edit_no_match']);
        // The append precondition withholds the tail digest and never confirms a guess.
        const append = await call(member, 'append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: randomUUID() });
        expect([append.isError, append.code]).toEqual([true, 'tail_changed']);
        expect(JSON.parse(String(append.body.detail)).current_tail_sha256).toBeNull();
        expect(await tailSha(member, slug)).toBeUndefined();
        // The receipt's diff blanks the citation line's quoted text.
        const editedRequestId = randomUUID();
        const edited = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], request_id: editedRequestId });
        expect(edited.isError).toBe(false);
        const receipt = await call(member, 'get_write_request', { request_id: editedRequestId });
        expect(JSON.stringify(receipt.body)).not.toContain('ALIAS_CANARY');
      });
    }, 180_000);

    test(`the bare-name oracle stays exactly as ruled: folder and link probes answer missing == unreadable, only a bare probe differs (Capy 01M9G10Y20CPJ7P8C9703J1GZT) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The ruled trade-off (EMBER-11321-capy-r3-decision, option A): a bare single-word name with no live page
        // and no alias is a timeline provenance label and stays editable, so a bare probe that names a hidden
        // page is refused where a label is accepted — the narrow, named loss. This test pins the oracle's exact
        // limits so no later change widens it silently: folder-shaped and link-shaped probes keep the
        // missing-equals-unreadable rule everywhere (no oracle), and the bare probe keeps the difference in the
        // one ruled direction only.
        const member = await memberAuth('fix-member');
        await addMember(engine, 'reader-example');
        await engine.putPage('notes/oracle-hidden', { type: 'note', title: 'Oracle hidden', compiled_truth: 'ORACLE hidden private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        await engine.putPage('bare-hidden', { type: 'note', title: 'Bare hidden', compiled_truth: 'BARE hidden private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        const cases: Array<[string, string, string]> = [
          ['notes/oracle-hidden', 'notes/oracle-missing', 'ORACLE_FOLDER_CANARY'],
          ['bare-hidden', 'bare-missing', 'ORACLE_BARE_CANARY'],
        ];
        for (const [cited, missing, canary] of cases) {
          const slug = `notes/oracle-${canary.includes('FOLDER') ? 'folder' : 'bare'}`;
          await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n- **2026-12-10** | ${cited} — ${canary}\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
          const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
          const overHidden = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: `- **2026-12-10** | ${cited} — ${canary}`, new_text: '' }], request_id: randomUUID() });
          expect([overHidden.isError, overHidden.code, `${cited} hidden`]).toEqual([true, 'edit_no_match', `${cited} hidden`]);
          const missingSlug = `notes/oracle-${canary.includes('FOLDER') ? 'folder' : 'bare'}-missing`;
          await engine.putPage(missingSlug, { type: 'note', title: missingSlug, timeline: '', compiled_truth: `Intro line\n- **2026-12-10** | ${missing} — ${canary}_MISSING\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
          const missingRevision = (await engine.readPageSnapshot(missingSlug, { sourceId: 'default' }))!.revision;
          const overMissing = await call(member, 'edit_page', { slug: missingSlug, expected_revision: missingRevision, edits: [{ old_text: `- **2026-12-10** | ${missing} — ${canary}_MISSING`, new_text: '' }], request_id: randomUUID() });
          // A folder-shaped missing name answers as unreadable (refused, the anti-oracle); a bare missing name
          // is a label (editable). Only these two answers exist, and only in the ruled directions.
          expect([overMissing.isError, overMissing.code, `${missing} missing`]).toEqual(cited.includes('/') ? [true, 'edit_no_match', `${missing} missing`] : [false, undefined, `${missing} missing`]);
        }
      });
    }, 180_000);

    test(`the publication gate never reads the ambient caller's grant, and the writer's own read grades keep its grant (Capy 01M9G10Y20CPJ7P8C9703J1GZV) (${kind})`, async () => {
      await fixture(kind, async () => {
        // renderWriterReadPolicy fell back to the ambient caller-access record for the grant, so a stored
        // publication's answer depended on whatever caller scope surrounded it (none in consumer.ts and
        // effect-recovery.ts, a foreign one under a dispatch): a granted credential lost its own grant, and a
        // writer under another caller's grant was widened. The gate now renders an explicit empty grant — the
        // same answer everywhere — while the writer's own read grades keep gathering its grant.
        const member = await memberAuth('fix-member');
        await addMember(engine, 'reader-example');
        // A page the writer's member access admits (its readers name the member) that only the privacy part
        // hides: the one shape a private-pages grant can open, so the ambient grant is the only difference
        // between the two scopes below.
        await engine.putPage('notes/gate-private', { type: 'note', title: 'Gate private', compiled_truth: 'GATE private.', timeline: '', frontmatter: { readable_by: ['member:fix-member'], visibility: 'private' } }, { sourceId: 'default' });
        const authority = { version: 1, principal: { kind: 'legacy_token', id: String(member.principal.id) }, remote: true, excludePrivate: true, sourceId: 'default',
          sourceIncarnation: 'unused', scopes: ['read', 'write'], operations: null, slugPrefixes: null } as unknown as WriteAuthority;
        const gate = () => authorizePageVisibility(engine, authority, 'notes/gate-private').then(() => 'allowed', (e: { code: string }) => e.code);
        const bare = await gate();
        const foreign = await withCallerAccess({ identity: ['member:fix-member'], privateReadableSources: ['default'] }, gate);
        expect(foreign).toBe(bare); // never the ambient caller's grant: same answer under a foreign scope
        expect(bare).toBe('page_not_found'); // and that answer is the readers test's refusal
        // The writer's own read grades keep its grant: a granted member's citation of the grant-opened private
        // page is not masked, so its edit over the citing line still matches.
        const grantName = `fixbatch-granted-${randomUUID().slice(0, 8)}`;
        const minted = await mintLegacyToken(engine, { name: grantName, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'fix-member' });
        await rescopeLegacyToken(engine, parseRescopeTokenArgs([grantName, '--private-pages', 'granted-sources']));
        const granted = { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: 'fix-member', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] } as unknown as Auth;
        const slug = 'notes/gate-grades';
        await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n- **2026-12-10** | notes/gate-private — GRADES_CANARY\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const over = await call(granted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: '- **2026-12-10** | notes/gate-private — GRADES_CANARY', new_text: '' }], request_id: randomUUID() });
        expect(over.isError).toBe(false);
      });
    }, 180_000);

    test(`the publication gate never inherits the ambient caller's privacy, owner or folder-coverage fields (carbon r11 MUST 1, GZV) (${kind})`, async () => {
      await fixture(kind, async () => {
        // withCallerAccess resets the ambient record only when an identity or audience is passed, so the gate's
        // { privateReadableSources: [] } wrap and renderWriterReadPolicy's own wrap still inherited the caller's
        // hidePrivate, owner and folderCoverage: a stored member write answered one way under no caller scope and
        // another under the owner's dispatch. Each field is checked on its own, then the reviewer's exact repro.
        // Every operation and persistence consumer runs in its engine's scope, which carries the schema version the
        // owner-only test renders by (outside one it fails closed and hides every page once an owner-only source exists).
        await withEngineScope(engine, async () => {
          const member = await memberAuth('fix-member');
          const scene = await ambientScene(member);
          const gate = (slug: string) => authorizePageVisibility(engine, scene.authority, slug).then(() => 'allowed', (e: { code: string }) => e.code);
          expect([await gate(scene.privateSlug), await gate(scene.derivedSlug), await gate(scene.publicSlug)]).toEqual(['page_not_found', 'page_not_found', 'allowed']);
          // Every field is gathered before one comparison, so a red run names each field that leaks, not the first.
          const under: string[][] = [], bare: string[][] = [];
          for (const { name, access, slug } of scene.ambient) {
            under.push([name, await withCallerAccess(access, () => gate(slug))]);
            bare.push([name, await gate(slug)]);
          }
          expect(under).toEqual(bare);
          // The reviewer's exact repro: the member's write gate under the owner's dispatch record.
          expect(await withCallerAccess({ identity: ['member:fix-owner'], hidePrivate: false, owner: true }, () => gate(scene.privateSlug))).toBe('page_not_found');
        });
      });
    }, 180_000);

    test(`the writer read policy renders the same text and rows under any ambient caller record (carbon r11 MUST 1, GZV) (${kind})`, async () => {
      await fixture(kind, async () => {
        await withEngineScope(engine, async () => {
          const member = await memberAuth('fix-member');
          const scene = await ambientScene(member);
          const policy = await writerReadPolicy(engine, scene.authority);
          const rows = async (slug: string, sql: string) => (await engine.executeRaw<{ slug: string }>(
            `SELECT p.slug FROM pages p WHERE p.source_id='default' AND p.slug=$1 AND ${sql}`, [slug])).map(r => r.slug);
          for (const hidePrivate of [true, false]) {
            const bare = renderWriterReadPolicy(policy, 'p', hidePrivate);
            expect([hidePrivate, await rows(scene.privateSlug, bare), await rows(scene.derivedSlug, bare), await rows(scene.publicSlug, bare)])
              .toEqual([hidePrivate, hidePrivate ? [] : [scene.privateSlug], [], [scene.publicSlug]]);
            const underRows: unknown[][] = [], bareRows: unknown[][] = [], underText: unknown[][] = [];
            for (const { name, access, slug } of scene.ambient) {
              const under = withCallerAccess(access, () => renderWriterReadPolicy(policy, 'p', hidePrivate));
              underRows.push([name, hidePrivate, await rows(slug, under)]);
              bareRows.push([name, hidePrivate, await rows(slug, bare)]);
              underText.push([name, hidePrivate, under === bare]);
            }
            expect(underRows).toEqual(bareRows);
            expect(underText).toEqual(scene.ambient.map(({ name }) => [name, hidePrivate, true]));
          }
          // The writer's own read grades (writerReadPolicyForReads) render from the writer alone too: built and
          // rendered under each ambient caller record, they match the grades built and rendered outside every record.
          const forReads = await writerReadPolicyForReads(engine, scene.authority);
          const builtUnder: unknown[][] = [];
          for (const { name, access } of scene.ambient) {
            const under = await withCallerAccess(access, () => writerReadPolicyForReads(engine, scene.authority));
            builtUnder.push([name, withCallerAccess(access, () => under('p')) === forReads('p'), under('p') === forReads('p')]);
          }
          expect(builtUnder).toEqual(scene.ambient.map(({ name }) => [name, true, true]));
        });
      });
    }, 180_000);

    test(`a delimiter at the head boundary and on a row boundary still names its source (Capy) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The ` — ` separator whose dash is the carry head's final character (its space past the boundary), and
        // the one whose dash ends a segment row inside a longer line: the delimiter walk used to resume past the
        // dash and never test it, so the cited page went unguarded and a writer who cannot read it could edit
        // through the block.
        const member = await memberAuth('fix-member');
        const owner = await memberAuth('fix-owner');
        await addMember(engine, 'reader-example');
        await engine.putPage('people/cited-hidden', { type: 'person', title: 'Cited hidden', compiled_truth: 'CITED hidden private.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
        await engine.putPage('people/cited-row', { type: 'person', title: 'Cited row', compiled_truth: 'CITED row private.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        const href = '/people/cited-hidden.md';
        // (a) the dash at line index 4095 — the carry head's final character, its space past the boundary — on a
        // line that never terminates (the carry path only runs for the page's unfinished last line).
        const headDash = `- **2025-06-18** | [${'L'.repeat(4048)}](${href}) — CUT_DASH_HEAD_CANARY ${'x'.repeat(2000)}`;
        const stage = async (slug: string, truth: string) => {
          const meta = { type: 'note', title: slug, frontmatter: {} };
          const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
            truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
            declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
            chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
          await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
          return (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        };
        {
          const truth = `Intro line\n${headDash}`;
          const snap = await stage('notes/cut-dash-head', truth);
          const edit = await call(member, 'edit_page', { slug: 'notes/cut-dash-head', expected_revision: snap.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
          expect([edit.isError, edit.code]).toEqual([true, 'edit_protected_span']);
        }
        // (b) MUST 3 (carbon r7): the dash at a segment row boundary — a line longer than one row, so the
        // segmenter cuts it mid-line, with the ` — ` dash as the row's final bytes and its space opening the next
        // row. The old fixture prepended `Intro line\n` twice and cut row 0 at the filler's newline, so the whole
        // 8,022-byte bullet landed in one row and the dash never crossed a row boundary at all; the test passed
        // for the wrong reason and an isolated revert of the delimiter walk's resume (page-edit.ts) stayed green.
        // The row byte ranges are asserted now, so the dash really sits on the boundary; the floorless owner is
        // the caller whose ungated walk reaches a dash two rows in (a guarded caller's window refuses first), so
        // the resume is what guards the citation for it.
        const bulletPrefix = `- **2025-06-18** | [A](/people/cited-row.md) `;
        const rowBytes = 1024 * 1024;
        // rows: `Intro line\n` alone (11 bytes), then the line in row-byte slices; the dash's last byte sits at the
        // second line-row's final byte (line offset 2 * rowBytes - 1): z-run + ` ` + the 3-byte dash lead there.
        const fillToDash = 2 * rowBytes - 4 - bulletPrefix.length;
        const rowDashLine = `${bulletPrefix}${'z'.repeat(fillToDash)} — CUT_DASH_ROW_CANARY`;
        {
          const truth = `Intro line\n${rowDashLine}`;
          const snap = await stage('notes/cut-dash-row', truth);
          const rows = await engine.readManifest(snap.page.id!);
          const ranges = rows.map(row => [Number(row.byteStart), row.byteLen]);
          expect(ranges).toEqual([[0, 11], [11, rowBytes], [11 + rowBytes, rowBytes], [11 + 2 * rowBytes, Buffer.byteLength(truth) - 11 - 2 * rowBytes]]);
          const dashLastByte = Buffer.byteLength(truth.slice(0, truth.indexOf('—') + 1)) - 1; // the 3-byte em dash's final byte
          expect(dashLastByte).toBe(11 + 2 * rowBytes - 1); // the second line-row's final byte
          expect(String.fromCharCode(Buffer.from(truth, 'utf8')[11 + 2 * rowBytes]!)).toBe(' '); // its space opens the next row
          const ownerEdit = await call(owner, 'edit_page', { slug: 'notes/cut-dash-row', expected_revision: snap.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
          expect([ownerEdit.isError, ownerEdit.code]).toEqual([true, 'edit_protected_span']);
          const memberEdit = await call(member, 'edit_page', { slug: 'notes/cut-dash-row', expected_revision: snap.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
          expect([memberEdit.isError, memberEdit.code]).toEqual([true, 'edit_protected_span']);
        }
      });
    }, 600_000);

    test(`ordinary long prose with a short year token does not open a cut (Capy) (${kind})`, async () => {
      await fixture(kind, async () => {
        // Pre-fix the unanchored tails admitted a 1-4 digit year, so a 4096+ line mentioning `3年` or `- **1`
        // with no pipe past it opened a cut whose remainder held no pipe and refused the edit whole as
        // unclassifiable — a fail-closed false refusal ordinary prose must not trip.
        const member = await memberAuth('fix-member');
        const slug = 'notes/prose-year-tokens';
        const prose = '我做了3年产品，也带过 - **1 小团队，这段长文不包含任何竖线分隔符。';
        const truth = `Intro line\n${prose.repeat(Math.ceil(4300 / prose.length))}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const edit = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect(edit.isError).toBe(false);
      });
    }, 300_000);

    test(`the floorless owner's segmented edit keeps master's result on unclassifiable prose (Capy) (${kind})`, async () => {
      await fixture(kind, async () => {
        // A 4096+ CJK line mentioning `2024年` with no pipe past it opens the cut and used to throw the
        // classification refusal at the owner too, although the per-citation check is the only guard the
        // floorless owner needs. The owner's edit keeps master's result; a member's keeps the fail-closed
        // refusal — nothing is loosened for callers a citation can be hidden from.
        const owner = await memberAuth('fix-owner');
        const member = await memberAuth('fix-member');
        const slug = 'notes/owner-cjk-prose';
        const prose = '这是一段很长的中文段落，提到2024年的计划，没有竖线分隔符。';
        const truth = `Intro line\n${prose.repeat(Math.ceil(4300 / prose.length))}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const ownerEdit = await call(owner, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect(ownerEdit.isError).toBe(false);
        const afterOwner = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        // Carbon r7 MUST 1: the member's refusal was the classification throw on a pipe-free line — a false one,
        // since the whole-body grammar names a source only behind a `|`, so master serves this edit to every
        // caller. A pipe that never arrives seeds nothing, and the member's edit keeps master's result too.
        const memberEdit = await call(member, 'edit_page', { slug, expected_revision: afterOwner, edits: [{ old_text: 'Intro line edited', new_text: 'Intro line edited twice' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect(memberEdit.isError).toBe(false);
      });
    }, 300_000);

    test(`pipe-free CJK prose that names a year and a page refuses no edit (carbon r7 MUST 1) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's false-refusal repro: `2024年 memory/members/reader-example — …` pipe-free opens the cut
        // through the CN tail shape, and `!atSeparator && pipe < 0` threw the classification refusal at a guarded
        // caller up front. The line carries no `|`, so no citation grammar of the whole-body scan names a source
        // from it; the member's edit must keep master's answer.
        const member = await memberAuth('fix-member');
        const slug = 'notes/cjk-pipe-free-prose';
        const prose = '2024年 memory/members/reader-example — 这段总结没有竖线分隔符，不构成任何引用语法。';
        const truth = `Intro line\n${prose.repeat(Math.ceil(4500 / prose.length))}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const edit = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect(edit.isError).toBe(false);
      });
    }, 300_000);

    test(`a cut-open header whose pipe lands on a later row still guards the citation it names (carbon r7 MUST 1) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's bypass repro shape: the carry head cut inside a dated bullet's header, a decoy spaced
        // dash sat in the pre-pipe bytes, and the row ended before the pipe, so `from = pipe + 1 = 0` seeded the
        // source with the header bytes themselves. The walk matched the decoy dash, named a prose fragment that
        // resolves to nothing, and the floorless owner's per-citation check never saw the real citation
        // (`| memory/members/reader-example`) that the next row brought. The pipe must seed the source past
        // itself — never a header byte — so the owner's own reads keep refusing the cited member page.
        const owner = await memberAuth('fix-owner');
        const member = await memberAuth('fix-member');
        await addMember(engine, 'reader-example');
        await engine.putPage('memory/members/reader-example', { type: 'note', title: 'Reader example', compiled_truth: 'READER EXAMPLE own member page.', timeline: '', frontmatter: { readable_by: ['member:reader-example'] } }, { sourceId: 'default' });
        const slug = 'notes/rowpipe-header';
        const rowBytes = 1024 * 1024;
        const headCut = 4096;
        const bullet = 'p'.repeat(4000) + '- **2025-06-18** '; // ends at 4017; the 4096-char head cuts inside the filler past it
        const decoy = 'plain filler words with no slash and no pipe at all — spaced decoy dash then more plain filler ';
        const line = bullet
          + 'b'.repeat(headCut - bullet.length) // the head ends inside this filler
          + decoy // its spaced dash is the first delimiter past the head, still before the pipe
          + 'h'.repeat(rowBytes + 24 - headCut - decoy.length) // the row ends still inside the pre-pipe bytes
          + '| memory/members/reader-example — ROWPIPE_CANARY' + 'q'.repeat(100);
        const truth = `Intro line\n${line}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        const rows = await engine.readManifest(snap.page.id!);
        // The pipe really opens the second line-row: `Intro line\n` is its own row, the line's first row holds
        // only pre-pipe bytes, and the pipe sits past that row's end.
        expect(rows.map(row => [Number(row.byteStart), row.byteLen])).toEqual([[0, 11], [11, rowBytes], [11 + rowBytes, Buffer.byteLength(truth) - 11 - rowBytes]]);
        expect(truth.indexOf('|')).toBeGreaterThan(11 + rowBytes);
        const ownerEdit = await call(owner, 'edit_page', { slug, expected_revision: snap.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([ownerEdit.isError, ownerEdit.code]).toEqual([true, 'edit_protected_span']);
        // A guarded caller keeps the fail-closed classification refusal on a line this long — nothing is loosened.
        const memberEdit = await call(member, 'edit_page', { slug, expected_revision: snap.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([memberEdit.isError, memberEdit.code]).toEqual([true, 'edit_protected_span']);
      });
    }, 600_000);

    test(`the floorless owner's scan never drops cut-line bytes past the 8 KB window (Capy) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The delimiter sits past the source cap, in the bytes the ungated seed used to discard: the floorless
        // owner's per-citation check still needs them, or a citation to a page the owner's own reads refuse goes
        // unguarded. A member keeps the fail-closed classification refusal — nothing is loosened.
        const owner = await memberAuth('fix-owner');
        const member = await memberAuth('fix-member');
        await addMember(engine, 'reader-example');
        await engine.putPage('people/cited-owner', { type: 'person', title: 'Cited owner', compiled_truth: 'CITED owner private.', timeline: '', frontmatter: { readable_by: ['reader-example'] } }, { sourceId: 'default' });
        const slug = 'notes/owner-drop-window';
        const line = `- **2025-06-18** | [A](/people/cited-owner.md) ${'z'.repeat(9950)} — OWNER_DROP_CANARY`;
        const truth = `Intro line\n${line}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const ownerEdit = await call(owner, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([ownerEdit.isError, ownerEdit.code]).toEqual([true, 'edit_protected_span']);
        const memberEdit = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([memberEdit.isError, memberEdit.code]).toEqual([true, 'edit_protected_span']);
      });
    }, 300_000);

    test(`a post-dash indent classifies in one pass, not past the prepare budget (carbon r4) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's DoS head: a refusing head whose indent the engine used to split run by run — 19.3 s for
        // one head, past the synchronous prepare budget, so the guard's answer arrived as write_pending instead.
        // The junk line is the page's final UNFINISHED line (that is what the carry head classifies), so the
        // citation bullet sits before it; the refusal must still arrive in-call.
        const member = await memberAuth('fix-member');
        const slug = 'notes/cut-postdash-indent';
        const truth = `Intro line\n- **2024-01-01** | ${CITED} — POSTDASH_INDENT_CANARY | notes/public — ok \n- ${' '.repeat(4090)}${'x'.repeat(400_000)}`;
        const meta = { type: 'note', title: slug, frontmatter: {} };
        const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
          truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
          declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
          chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
        await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const startedAt = Date.now();
        const edit = await call(member, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([edit.isError, edit.code]).toEqual([true, 'edit_protected_span']);
        expect(Date.now() - startedAt, 'the scan must classify in one pass, not past the 10 s write wait').toBeLessThan(10_000);
      });
    }, 300_000);

    test(`a stored on_behalf_of writer's read policy mirrors its own reads (MUST B) (${kind})`, async () => {
      await fixture(kind, async () => {
        // The reviewer's NEW MUST B repros (carbon r3): the stored writer's read policy widened beyond what its
        // own get_page answers — a multi-entry audience read as the union of its members' readers, a guest
        // audience kept the credential's private-pages grant, and a labelled-only credential writing for another
        // member dropped its own restriction. Each edit must refuse exactly as the caller's own get_page of the
        // cited page refuses (page_not_found): a citation the writer cannot read never matches old_text.
        for (const id of ['reader-example', 'member-example']) await addMember(engine, id);
        // (1) The union: the cited page names reader-example only, so the intersection with member-example
        // refuses it, while a flat union of the two identities would admit it.
        const audienceAuth = await memberAuth('fix-member', {}, ['member:reader-example', 'member:member-example']);
        await engine.putPage('notes/union-cited', { type: 'note', title: 'Union cited', compiled_truth: 'UNION private.', timeline: '', frontmatter: { readable_by: ['reader-example'] } }, { sourceId: 'default' });
        await engine.putPage('notes/union-parent', { type: 'note', title: 'Union parent', timeline: '', compiled_truth: `**2025-06-18** | notes/union-cited — AUDIENCE_UNION_SECRET_CANARY`, frontmatter: {} }, { sourceId: 'default' });
        const unionRead = await callAs(audienceAuth, ['reader-example', 'member-example'], 'get_page', { slug: 'notes/union-cited' });
        expect([unionRead.isError, unionRead.code]).toEqual([true, 'page_not_found']);
        const unionRevision = (await engine.readPageSnapshot('notes/union-parent', { sourceId: 'default' }))!.revision;
        const unionProbe = await callAs(audienceAuth, ['reader-example', 'member-example'], 'edit_page', { slug: 'notes/union-parent', expected_revision: unionRevision, edits: [{ old_text: 'AUDIENCE_UNION_SECRET_CANARY', new_text: 'guessed' }], request_id: randomUUID() });
        expect([unionProbe.isError, unionProbe.code]).toEqual([true, 'edit_no_match']);
        // (2) The guest grant: the credential carries a granted_sources private-pages grant, but a guest audience
        // is not a single member, so its reads get no private pages — and neither may its writes.
        const grantedAuth = await memberAuth('fix-member', { privatePages: { mode: 'granted_sources', sources: ['default'] } }, ['guest']);
        await engine.executeRaw(`UPDATE access_tokens SET private_pages='granted_sources' WHERE id=$1::uuid`, [grantedAuth.principal.id]);
        __resetPrivateVisibilityCacheForTests();
        await engine.putPage('notes/guest-cited', { type: 'note', title: 'Guest cited', compiled_truth: 'GUEST private.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
        await engine.putPage('notes/guest-parent', { type: 'note', title: 'Guest parent', timeline: '', compiled_truth: `**2025-06-18** | notes/guest-cited — GUEST_PRIVATE_GRANT_CANARY`, frontmatter: {} }, { sourceId: 'default' });
        const guestRead = await callAs(grantedAuth, ['guest'], 'get_page', { slug: 'notes/guest-cited' });
        expect([guestRead.isError, guestRead.code]).toEqual([true, 'page_not_found']);
        const guestRevision = (await engine.readPageSnapshot('notes/guest-parent', { sourceId: 'default' }))!.revision;
        const guestProbe = await callAs(grantedAuth, ['guest'], 'edit_page', { slug: 'notes/guest-parent', expected_revision: guestRevision, edits: [{ old_text: 'GUEST_PRIVATE_GRANT_CANARY', new_text: 'guessed' }], request_id: randomUUID() });
        expect([guestProbe.isError, guestProbe.code]).toEqual([true, 'edit_no_match']);
        // (3) The labelled bound: a labelled-only credential writing for member-example keeps its own
        // restriction — the open cited page names neither of them, so its reads refuse it.
        await addMember(engine, 'labelled-example');
        await setMemberLabelledOnly(engine, 'labelled-example', true, { remote: false });
        const labelledAuth = await memberAuth('labelled-example', {}, ['member:member-example']);
        await engine.putPage('notes/labelled-cited', { type: 'note', title: 'Labelled cited', compiled_truth: 'LABELLED private.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage('notes/labelled-parent', { type: 'note', title: 'Labelled parent', timeline: '', compiled_truth: `**2025-06-18** | notes/labelled-cited — LABELLED_BOUND_BYPASS_CANARY`, frontmatter: { readable_by: ['member-example'] } }, { sourceId: 'default' });
        const labelledRead = await callAs(labelledAuth, ['member-example'], 'get_page', { slug: 'notes/labelled-cited' });
        expect([labelledRead.isError, labelledRead.code]).toEqual([true, 'page_not_found']);
        const labelledRevision = (await engine.readPageSnapshot('notes/labelled-parent', { sourceId: 'default' }))!.revision;
        const labelledProbe = await callAs(labelledAuth, ['member-example'], 'edit_page', { slug: 'notes/labelled-parent', expected_revision: labelledRevision, edits: [{ old_text: 'LABELLED_BOUND_BYPASS_CANARY', new_text: 'guessed' }], request_id: randomUUID() });
        expect([labelledProbe.isError, labelledProbe.code]).toEqual([true, 'edit_no_match']);
        await setMemberLabelledOnly(engine, 'labelled-example', false, { remote: false });
      });
    }, 300_000);
  });
}


/** Re-grant or revoke a cited page's readers through its frontmatter (the row's readers set is derived from
 * there), then wait (bounded) until the derived row shows the intended set twice: a putPage-based change rides the
 * pending-write queue under write_through=false and can publish after a newer state, so this path never queues. */
/** The pages and ambient records of the carbon r11 GZV tests: a private page whose readers name the member (only the
 * privacy part hides it), a page derived from an owner-only source (only the owner-only part hides it) and a public
 * page; each ambient record carries one field that must not bleed into the publication gate. */
async function ambientScene(member: Auth): Promise<{ authority: WriteAuthority; privateSlug: string; derivedSlug: string; publicSlug: string;
  ambient: Array<{ name: string; access: Parameters<typeof withCallerAccess>[0]; slug: string }> }> {
  const privateSlug = 'notes/gate-private', derivedSlug = 'notes/gate-derived', publicSlug = 'notes/gate-public';
  await engine.putPage(privateSlug, { type: 'note', title: 'Gate private', compiled_truth: 'GATE private.', timeline: '', frontmatter: { readable_by: ['member:fix-member'], visibility: 'private' } }, { sourceId: 'default' });
  await engine.putPage(publicSlug, { type: 'note', title: 'Gate public', compiled_truth: 'GATE public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault-example', 'vault-example', '{"owner_only": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`);
  await engine.putPage('notes/vault-secret', { type: 'note', title: 'Vault', compiled_truth: 'VAULT secret.', timeline: '', frontmatter: {} }, { sourceId: 'vault-example' });
  await engine.putPage(derivedSlug, { type: 'note', title: 'Gate derived', compiled_truth: 'GATE derived.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  const id = async (slug: string, source: string) => String((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1 AND source_id=$2', [slug, source]))[0]!.id);
  await engine.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
    [await id(derivedSlug, 'default'), await id('notes/vault-secret', 'vault-example')]);
  __resetPrivateVisibilityCacheForTests();
  const authority = { version: 1, principal: { kind: 'legacy_token', id: String(member.principal.id) }, remote: true, excludePrivate: true, sourceId: 'default',
    sourceIncarnation: 'unused', scopes: ['read', 'write'], operations: null, slugPrefixes: null } as unknown as WriteAuthority;
  return { authority, privateSlug, derivedSlug, publicSlug, ambient: [
    { name: 'hidePrivate:false', access: { hidePrivate: false }, slug: privateSlug },
    { name: 'owner:true', access: { owner: true }, slug: derivedSlug },
    { name: 'folderCoverage', access: { folderCoverage: [{ source_id: 'default', prefix: '' }] }, slug: publicSlug },
  ] };
}

async function setReaders(slug: string, readers: string[]): Promise<void> {
  const want = readers.map(r => `member:${r}`).sort().join(',');
  const read = async (): Promise<string | null> => {
    const row = (await engine.executeRaw<{ page_readers: string[] | string | null }>(
      'SELECT page_readers FROM pages WHERE source_id=\'default\' AND slug=$1', [slug]))[0];
    const value = row?.page_readers;
    if (value == null) return null;
    const list = typeof value === 'string' ? value.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : [...value];
    return list.sort().join(',');
  };
  for (let i = 0; i < 60; i++) {
    await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{readable_by}', $1::text::jsonb), page_readers = $2::text[] WHERE source_id='default' AND slug=$3`,
      [JSON.stringify(readers), readers.map(r => `member:${r}`), slug]);
    const first = await read();
    await new Promise(resolve => setTimeout(resolve, 150));
    const second = await read();
    if (first === want && second === want) return;
  }
  throw new Error(`readers never settled on ${slug}: expected ${want}`);
}

/** Poll an ALREADY-RUNNING persistence consumer until `requestId` leaves the pending states. Stopping the owner
 * between two publishes poisons the next dispatch (the closing window), so a test that publishes twice starts
 * the consumer once, settles each write through this, and stops it after the last one. */
async function waitPublished(requestId: string): Promise<string> {
  for (let i = 0; i < 150; i++) {
    const [row] = await engine.executeRaw<{ state: string }>(`SELECT state FROM persistence_requests WHERE request_id=$1::uuid`, [requestId]);
    if (row && !['pending', 'preparing', 'admitted'].includes(row.state)) return row.state;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return 'timeout';
}

/** Drive the background persistence consumer until `requestId` leaves the pending states (MUST 6: the publication path). */
async function publishAndWait(requestId: string): Promise<string> {
  const { startPersistenceConsumer, stopPersistenceConsumer } = await import('../src/core/persistence/service.ts');
  startPersistenceConsumer(engine, { engine: engine.kind === 'pglite' ? 'pglite' : 'postgres', embedding_disabled: true } as never);
  try {
    for (let i = 0; i < 150; i++) {
      const [row] = await engine.executeRaw<{ state: string }>(`SELECT state FROM persistence_requests WHERE request_id=$1::uuid`, [requestId]);
      if (row && !['pending', 'preparing', 'admitted'].includes(row.state)) return row.state;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return 'timeout';
  } finally {
    await stopPersistenceConsumer(engine);
  }
}

for (const kind of testBackends()) {
  describe(`carbon r2 fix batch (${kind})`, () => {

    test(`a receipt never leaks revoked citation bytes removed or quoted mid-block (MUST 1) (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        // Repro (1): the edit removes a two-line citation block; after revocation the receipt must not quote it.
        await engine.putPage('notes/revocable-a', { type: 'note', title: 'A', compiled_truth: 'A body.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        await engine.putPage('notes/receipt-leak-a', { type: 'note', title: 'LA', timeline: '', compiled_truth: 'Intro\n- **2025-06-18** | notes/revocable-a — REVOKED_REMOVED_SECRET_CANARY\n  indented REVOKED_CONT_SECRET_CANARY\nOutro', frontmatter: {} }, { sourceId: 'default' });
        let revision = (await engine.readPageSnapshot('notes/receipt-leak-a', { sourceId: 'default' }))!.revision;
        const removed = await call(member, 'edit_page', { slug: 'notes/receipt-leak-a', expected_revision: revision, edits: [{ old_text: '- **2025-06-18** | notes/revocable-a — REVOKED_REMOVED_SECRET_CANARY\n  indented REVOKED_CONT_SECRET_CANARY', new_text: 'Cleaned line' }], request_id: randomUUID() });
        expect([removed.isError, 'repro1 commit']).toEqual([false, 'repro1 commit']);
        const revokedA = (await engine.readPageSnapshot('notes/revocable-a', { sourceId: 'default' }))!.revision;
        await engine.putPage('notes/revocable-a', { type: 'note', title: 'A', compiled_truth: 'A body.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default', expectedRevision: revokedA });
        const receiptA = await call(member, 'get_write_request', { request_id: String(removed.body.request_id) });
        expect(receiptA.isError).toBe(false);
        const diffA = String((receiptA.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diffA).not.toContain('REVOKED_REMOVED_SECRET_CANARY');
        expect(diffA).not.toContain('REVOKED_CONT_SECRET_CANARY');
        // Repro (2): a later edit makes the first receipt stale while its hunk quotes a mid-block continuation.
        await engine.putPage('notes/revocable-b', { type: 'note', title: 'B', compiled_truth: 'B body.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        await engine.putPage('notes/receipt-leak-b', { type: 'note', title: 'LB', timeline: '', compiled_truth: '- **2025-06-18** | notes/revocable-b — Top summary\n  c1\n  c2\n  c3\n  cont REVOKED_MIDBLOCK_HUNK_CANARY\n  c5\nFooter target', frontmatter: {} }, { sourceId: 'default' });
        revision = (await engine.readPageSnapshot('notes/receipt-leak-b', { sourceId: 'default' }))!.revision;
        const first = await call(member, 'edit_page', { slug: 'notes/receipt-leak-b', expected_revision: revision, edits: [{ old_text: 'Footer target', new_text: 'Footer v2' }], request_id: randomUUID() });
        expect([first.isError, 'repro2 commit']).toEqual([false, 'repro2 commit']);
        const revokedB = (await engine.readPageSnapshot('notes/revocable-b', { sourceId: 'default' }))!.revision;
        await engine.putPage('notes/revocable-b', { type: 'note', title: 'B', compiled_truth: 'B body.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default', expectedRevision: revokedB });
        const ownerForStale = await memberAuth('fix-owner');
        revision = (await engine.readPageSnapshot('notes/receipt-leak-b', { sourceId: 'default' }))!.revision;
        const second = await call(ownerForStale, 'edit_page', { slug: 'notes/receipt-leak-b', expected_revision: revision, edits: [{ old_text: '- **2025-06-18** | notes/revocable-b — Top summary\n  c1\n  c2\n  c3\n  cont REVOKED_MIDBLOCK_HUNK_CANARY\n  c5\nFooter v2', new_text: 'Header\nFooter v2' }], request_id: randomUUID() });
        expect(second.isError).toBe(false);
        const receiptB = await call(member, 'get_write_request', { request_id: String(first.body.request_id) });
        expect(receiptB.isError).toBe(false);
        const diffB = String((receiptB.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diffB).not.toContain('REVOKED_MIDBLOCK_HUNK_CANARY');
      });
    }, 300_000);

    test(`the citation guard covers pages the owner's own reads refuse (MUST 2) (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner');
        // Repro (1): under the opt-in, another member's personal memory page stays closed to the owner.
        await engine.setConfig('access.owner_reads_restricted', '1');
        __resetPrivateVisibilityCacheForTests();
        await addMember(engine, 'reader-example');
        await engine.putPage('memory/members/reader-example', { type: 'note', title: 'MM', compiled_truth: 'Member memory.', timeline: '', frontmatter: { readable_by: ['reader-example'] } }, { sourceId: 'default' });
        await engine.putPage('notes/cites-mm', { type: 'note', title: 'CitesMM', timeline: '', compiled_truth: 'Top\n- **2025-06-18** | memory/members/reader-example — MEMBER_MEMORY_SECRET_CANARY\nBottom', frontmatter: {} }, { sourceId: 'default' });
        const refusedRead = await call(owner, 'get_page', { slug: 'memory/members/reader-example' });
        expect([refusedRead.isError, refusedRead.code]).toEqual([true, 'page_not_found']);
        const revision = (await engine.readPageSnapshot('notes/cites-mm', { sourceId: 'default' }))!.revision;
        const probe = await call(owner, 'edit_page', { slug: 'notes/cites-mm', expected_revision: revision, edits: [{ old_text: 'MEMBER_MEMORY_SECRET_CANARY', new_text: 'guessed' }], request_id: randomUUID() });
        expect([probe.isError, probe.code]).toEqual([true, 'edit_no_match']);
        await engine.setConfig('access.owner_reads_restricted', '0');
        __resetPrivateVisibilityCacheForTests();
        // Repro (2): with the opt-in off (default), a readers-list page omitting the owner stays closed to it.
        await engine.putPage('notes/reader-only', { type: 'note', title: 'RO', compiled_truth: 'Reader only.', timeline: '', frontmatter: { readable_by: ['reader-example'] } }, { sourceId: 'default' });
        await engine.putPage('notes/cites-ro-owner', { type: 'note', title: 'CitesRO', timeline: '', compiled_truth: 'Top\n- **2025-06-18** | notes/reader-only — OWNER_REFUSED_SUMMARY_CANARY\nBottom', frontmatter: {} }, { sourceId: 'default' });
        const refusedRo = await call(owner, 'get_page', { slug: 'notes/reader-only' });
        expect([refusedRo.isError, refusedRo.code]).toEqual([true, 'page_not_found']);
        const roRevision = (await engine.readPageSnapshot('notes/cites-ro-owner', { sourceId: 'default' }))!.revision;
        const roProbe = await call(owner, 'edit_page', { slug: 'notes/cites-ro-owner', expected_revision: roRevision, edits: [{ old_text: 'OWNER_REFUSED_SUMMARY_CANARY', new_text: 'guessed' }], request_id: randomUUID() });
        expect([roProbe.isError, roProbe.code]).toEqual([true, 'edit_no_match']);
      });
    }, 300_000);

    test(`the owner's appends, receipts and floored edits stay master's bytes (MUST 5) (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner');
        await addMember(engine, 'reader-example');
        // Byte case (1): a visibility-private cited page; the owner appends both shapes and master commits both.
        await engine.putPage('notes/cited-private', { type: 'note', title: 'Priv', compiled_truth: 'Private cited.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
        for (const [slug, segmented] of [['notes/priv-owner-inline', false], ['notes/priv-seg', true]] as const) {
          const bullet = `**2025-06-18** | notes/cited-private — priv-summary`;
          const truth = segmented
            ? `Intro line\n${'q'.repeat(MiB + 8192 - Buffer.byteLength(bullet) - 66)}\n${bullet}\n${'q'.repeat(64)}`
            : `Intro.\n${'filler line\n'.repeat(400)}${bullet}\n  tail-continuation`;
          if (segmented) await forcedCutPageTailCited(slug, bullet);
          else await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: truth, frontmatter: {} }, { sourceId: 'default' });
          const digest = await tailSha(owner, slug);
          expect(String(digest)).toMatch(/^[0-9a-f]{64}$/);
          const appended = await call(owner, 'append_page', { slug, text: 'owner append', region: 'truth', expected_tail_sha256: digest, request_id: randomUUID() });
          expect([appended.isError, `${slug} append`]).toEqual([false, `${slug} append`]);
        }
        // Byte case (2): the opt-in on, a readers-list page the owner reads; the owner's append commits.
        await engine.setConfig('access.owner_reads_restricted', '1');
        __resetPrivateVisibilityCacheForTests();
        await engine.putPage('notes/cited-ro', { type: 'note', title: 'CRO', compiled_truth: 'Cited RO.', timeline: '', frontmatter: { readable_by: ['reader-example'] } }, { sourceId: 'default' });
        await engine.putPage('notes/ro-inline', { type: 'note', title: 'RO-inline', timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}**2025-06-18** | notes/cited-ro — ro-summary\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
        const roDigest = await tailSha(owner, 'notes/ro-inline');
        expect(String(roDigest)).toMatch(/^[0-9a-f]{64}$/);
        const roAppend = await call(owner, 'append_page', { slug: 'notes/ro-inline', text: 'owner ro append', region: 'truth', expected_tail_sha256: roDigest, request_id: randomUUID() });
        expect([roAppend.isError, 'ro append']).toEqual([false, 'ro append']);
        // Byte case (3): two edits, then the first receipt keeps master's real diff (citation lines visible).
        let revision = (await engine.readPageSnapshot('notes/ro-inline', { sourceId: 'default' }))!.revision;
        const roFirst = await call(owner, 'edit_page', { slug: 'notes/ro-inline', expected_revision: revision, edits: [{ old_text: 'ro-summary', new_text: 'ro-summary v2' }], request_id: randomUUID() });
        expect(roFirst.isError).toBe(false);
        revision = (await engine.readPageSnapshot('notes/ro-inline', { sourceId: 'default' }))!.revision;
        const roSecond = await call(owner, 'edit_page', { slug: 'notes/ro-inline', expected_revision: revision, edits: [{ old_text: 'Intro.', new_text: 'Top ro v2' }], request_id: randomUUID() });
        expect(roSecond.isError).toBe(false);
        const roReceipt = await call(owner, 'get_write_request', { request_id: String(roFirst.body.request_id) });
        expect(roReceipt.isError).toBe(false);
        const roDiff = String((roReceipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(roDiff).toContain('ro-summary v2');
        expect(roDiff).not.toContain('[hidden]');
        await engine.setConfig('access.owner_reads_restricted', '0');
        __resetPrivateVisibilityCacheForTests();
        // Byte case (4): under the filter policy the owner reads the cited page; its edit commits.
        await engine.setConfig('trust.read_policy', 'filter');
        const privRevision = (await engine.readPageSnapshot('notes/priv-owner-inline', { sourceId: 'default' }))!.revision;
        const filterEdit = await call(owner, 'edit_page', { slug: 'notes/priv-owner-inline', expected_revision: privRevision, edits: [{ old_text: 'priv-summary', new_text: 'priv-summary v2' }], request_id: randomUUID() });
        expect([filterEdit.isError, 'filter edit']).toEqual([false, 'filter edit']);
        await engine.setConfig('trust.read_policy', 'label');
      });
    }, 300_000);

    test(`link-shaped citations stay hidden on segmented admission, publication and the receipt (MUST 6) (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        await engine.putPage('notes/cited-private', { type: 'note', title: 'Priv', compiled_truth: 'Private cited.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        const bullet = `**2025-06-18** | [[notes/cited-private.md]] — LINKSHAPE_ADMIT_CANARY`;
        // (a) The segmented admission guard (page-edit.ts assertSegmentedCitationsReadable) refuses while the
        // cited page is unreadable at admission.
        await forcedCutPageTailCited('notes/linkshape-seg', bullet);
        const rev = (await engine.readPageSnapshot('notes/linkshape-seg', { sourceId: 'default' }))!.revision;
        await setReaders('notes/cited-private', ['fix-owner']);
        const admission = await call(member, 'edit_page', { slug: 'notes/linkshape-seg', expected_revision: rev, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect([admission.isError, admission.code]).toEqual([true, 'edit_protected_span']);
        // (b) The publication re-check (assertEditCitationsStillReadable) refuses a citation revoked after
        // admission: the consumer publishes and the write ends failed.
        await setReaders('notes/cited-private', ['fix-owner', 'fix-member']);
        const rev2 = (await engine.readPageSnapshot('notes/linkshape-seg', { sourceId: 'default' }))!.revision;
        const pending = await call(member, 'edit_page', { slug: 'notes/linkshape-seg', expected_revision: rev2, edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], within: { byte_start: 0, byte_end: 5000 }, request_id: randomUUID() });
        expect(pending.isError).toBe(false);
        await setReaders('notes/cited-private', ['fix-owner']);
        // The publication re-check (page-edit.ts assertEditCitationsStillReadable) exactly as the consumer runs
        // it: on the stored row, inside a transaction. A citation revoked after admission refuses the publication.
        const { assertEditCitationsStillReadable } = await import('../src/core/persistence/page-edit.ts');
        const { getWriteRequest } = await import('../src/core/persistence/journal.ts');
        const pendingRow = await getWriteRequest(engine, member.principal, String(pending.body.request_id));
        expect(pendingRow).not.toBeNull();
        let pubRefusal: string | null = null;
        try { await engine.transaction(tx => assertEditCitationsStillReadable(tx, pendingRow!, undefined)); }
        catch (error) { pubRefusal = (error as { code?: string }).code ?? String(error); }
        expect([pubRefusal, 'publication refused']).toEqual(['permission_denied', 'publication refused']);
        // (c) The receipt's stored diff (persistence.ts redactHiddenCitationDiff) blanks a citation revoked
        // after a committed edit quoted it. R2 MUST 6 (carbon r3): the edit reaches the cited bullet itself at
        // the +1 MiB tail, so the receipt's diff quotes the citation — reverting the receipt's own target
        // resolver alone turns this part red, which the old head-window edit never could.
        await setReaders('notes/cited-private', ['fix-owner', 'fix-member']);
        const rev3 = (await engine.readPageSnapshot('notes/linkshape-seg', { sourceId: 'default' }))!.revision;
        const bulletAt = MiB + 8192 - Buffer.byteLength(bullet) - 54; // the tail bullet's first stored byte
        const quoted = await call(member, 'edit_page', { slug: 'notes/linkshape-seg', expected_revision: rev3, edits: [{ old_text: 'LINKSHAPE_ADMIT_CANARY', new_text: 'LINKSHAPE_ADMIT_CANARY v2' }], within: { byte_start: bulletAt - 128, byte_end: bulletAt + 192 }, request_id: randomUUID() });
        expect(quoted.isError).toBe(false);
        await publishAndWait(String(quoted.body.request_id));
        await setReaders('notes/cited-private', ['fix-owner']);
        const receipt = await call(member, 'get_write_request', { request_id: String(quoted.body.request_id) });
        expect(receipt.isError).toBe(false);
        const diff = String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
        expect(diff).not.toContain('LINKSHAPE_ADMIT_CANARY');
      });
    }, 300_000);
  });
}


/** Master's diff for the MUST 5 repro, byte-exact: pinned from a run of master d2a98f77cf (the PR's Testing
 * section records the master-against-fixed byte-identity run). */
export const MASTER_PLAIN_DIFF = '--- a/notes/plain.md\n+++ b/notes/plain.md\n@@ -4,4 +4,5 @@\n ---\n \n - Milk\n+- Bread\n - Eggs\n';

/** Master's diff for the MUST A repro, byte-exact: pinned from a run of master 74678105be (carbon r3's live repro —
 * a stale receipt over plain indented markdown, whose hunk opens on indented lines with no bullet above). */
export const MASTER_PLAIN_INDENTED_DIFF = '--- a/notes/plain-indented.md\n+++ b/notes/plain-indented.md\n@@ -8,6 +8,6 @@\n ## Hardware\n \n - Hammer\n-  - Nails\n+  - Screws\n - Wrench\n \n';

/** Master's diff for the MUST A segmented repro, byte-exact: pinned from a run of master 2ebe3d087b (carbon r4's
 * live repro — the same stale receipt over plain indented markdown on a segmented page, whose archived base is a
 * generation reference). */
export const MASTER_SEG_PLAIN_INDENTED_DIFF = '--- a/notes/plain-seg-ind.md\n+++ b/notes/plain-seg-ind.md\n@@ -8,6 +8,6 @@\n ## Hardware\n \n - Hammer\n-  - Nails\n+  - Screws\n - Wrench\n \n';
