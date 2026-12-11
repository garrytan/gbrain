/**
 * PR 11321 carbon round 12: the four MUST items Ember's ruling sent back for a fix. Every test is fail-first: red on
 * 10bad665d1, green with its fix, on PGLite and Postgres.
 *
 * MUST 1: a segmented line cut at the end of a separator run (a dash run that fills the 64 KiB head, or ends in a
 *   pipe at the head) may still be a pipe bullet whose source sits past the head. The streamed scan reads it as the
 *   whole-body grammar reads the whole line — hidden when its source is — so a receipt diff on that page is withheld.
 * MUST 2: a citation bullet that names several pages is hidden when any of them is hidden, and a citation of a page in
 *   a source the caller's reads do not reach is judged without probing that source, so an existing and a missing page
 *   there answer alike (no existence oracle through the tail digest).
 * MUST 3: (3.1) a caller reads a cited source exactly as its get_page reads it (a no-grant credential on a federated
 *   brain included); (3.2) a stored stdio writer's reads reach the federated sources its grant ceiling allows;
 *   (3.3) an archived source, and a deleted OAuth client's grant, read nothing.
 * MUST 4: a stored write whose audience lost its may_act_for re-resolves to the guest identity and never keeps the
 *   owner's relaxed privacy.
 *
 * Carbon round 13, red on 889477f006 and green with its fix:
 * MUST A: a citation's bare-path candidates inside a link label or URL are not targets; a bare path, lone or beside an
 *   authored link, keeps the missing-equals-unreadable rule (capy-r17 (2)), and a link naming no page here adds none.
 * MUST B: a stdio writer bound to a member reads the federated floor minus other members' personal sources.
 * MUST C and D (oracles from the /ship r2d specialist): a writer who cannot read a hidden citation block never
 *   confirms a guess of its text. C: a guessed continuation in the writer's own prose gives the same later receipt,
 *   right or wrong. D: a guessed copy of a leading hidden block never stands in for the real block's line start, so
 *   an edit that would merge the real block into the line before it is refused, right or wrong.
 *
 * Carbon round 14, red on 3710dabd0f and green with its fix:
 * MUST 1: a source that is only an external URL or link names no page, a nested-bracket label stays a label, and a
 *   live hidden slug inside a label or URL adds no target; a missing markdown target and a bare hidden path still hide.
 * MUST 2: the continuation of a citation the receipt's own diff names, hidden from the caller now, is blanked even
 *   while the page still sits at that request's revision: in a later hunk that opens inside it, and in its own hunk
 *   after the '+' line that replaced its bullet. The owner and allowed readers keep the whole diff.
 * NOTE 2: a section edit cannot move a hidden block's line start: every hidden piece that opens without a newline
 *   sits at the start of the body or right after a fence marker, so the line-start check there had no input to refuse.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriterValue } from '../src/core/persistence/identity.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { CITATION_LINE_HEAD_CHARS, segmentedHiddenCitationLineTexts } from '../src/core/persistence/segmented-citation-lines.ts';
import { applyPageSectionEdit, citationBlocks, hiddenCitationLineTexts } from '../src/core/persistence/page-edit.ts';
import type { Page } from '../src/core/types.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { writerCannotRead } from '../src/core/persistence/page-visibility.ts';
import { tailDigestCites } from '../src/core/ops/get-page-body.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const CITED = 'notes/hidden-citation';
const OTHER = 'other-src';
/** A visibility: private page with no reader label: only the owner's relaxed privacy reads it. */
const OWNER_PRIVATE = 'notes/owner-private';
const HEX = /^[0-9a-f]{64}$/;
/** Characters past the 64 KiB line head a segmented scan holds. */
const PAST_HEAD = 70 * 1024;
const SPACER = 'Spacer a\nSpacer b\nSpacer c\nSpacer d\n';
/** Lines enough to keep a page above the 512 KiB demotion floor, so it stays segmented. */
const FILLER_600K = `${'r'.repeat(1023)}\n`.repeat(600);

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

type Auth = Record<string, unknown>;

async function memberAuth(id: string, opts: { sources?: string[]; mayActFor?: string[] } = {}): Promise<Auth> {
  const sources = opts.sources ?? ['default'];
  const minted = await mintLegacyToken(engine, { name: `c12-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: sources, takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] }, scopes: ['read', 'write'],
    sourceId: 'default', allowedSources: sources, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) };
}

async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('pages.segmented_storage', 'on');
  for (const id of ['fix-owner', 'fix-member']) await addMember(engine, id);
  await setOwner(engine, 'fix-owner');
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [OTHER]);
  __resetPrivateVisibilityCacheForTests();
  await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
  await engine.putPage(OWNER_PRIVATE, { type: 'note', title: 'Owner private', compiled_truth: 'Owner-only synthetic content.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
  await engine.putPage('notes/public-anchor', { type: 'note', title: 'Anchor', compiled_truth: 'Public anchor.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  await engine.putPage('notes/public-two', { type: 'note', title: 'Two', compiled_truth: 'Public two.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  await engine.putPage('notes/cross-public', { type: 'note', title: 'Cross', compiled_truth: 'Cross-source readable.', timeline: '', frontmatter: {} }, { sourceId: OTHER });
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

type Out = { isError: boolean; code: unknown; body: Record<string, unknown> };

async function call(auth: Auth, name: string, params: Record<string, unknown>, audience?: readonly string[]): Promise<Out> {
  const ctx = { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
    ...(audience ? { onBehalfOf: { requestMeta: { on_behalf_of: audience } } } : {}) };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  const body = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  return { isError: out.isError === true, code: body.code, body };
}

async function tailSha(auth: Auth, slug: string, audience?: readonly string[]): Promise<unknown> {
  const out = await call(auth, 'get_page', { slug, body: 'none' }, audience);
  expect(out.isError).toBe(false);
  return (out.body.size as Record<string, unknown> | undefined)?.tail_sha256;
}

async function appendDigest(auth: Auth, slug: string, audience?: readonly string[]): Promise<unknown> {
  const append = await call(auth, 'append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: randomUUID() }, audience);
  expect([append.isError, append.code]).toEqual([true, 'tail_changed']);
  return JSON.parse(String(append.body.detail)).current_tail_sha256;
}

async function receiptDiff(auth: Auth, requestId: string): Promise<string> {
  const receipt = await call(auth, 'get_write_request', { request_id: requestId });
  expect(receipt.isError).toBe(false);
  return String((receipt.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
}

const revisionOf = async (slug: string, sourceId = 'default') => (await engine.readPageSnapshot(slug, { sourceId }))!.revision;

/** A page whose short body is one intro line, then one citation bullet of `source`, then a tail line. */
async function citingPage(slug: string, source: string, canary: string): Promise<string> {
  const line = `- **2026-12-10** | ${source} — ${canary}`;
  await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n${line}\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
  return line;
}

/** The stored authority of a remote write by the credential `auth`, as admission records it. */
const storedAuthority = (auth: Auth, extra: Partial<WriteAuthority> = {}) => ({ version: 1, principal: auth.principal, remote: true,
  sourceId: 'default', sourceIncarnation: 'unused', scopes: ['read', 'write'], operations: null, slugPrefixes: null, ...extra }) as unknown as WriteAuthority;

/** Cut lines that end a separator run at the 64 KiB head and finish as a pipe bullet citing CITED past it. */
function separatorRunCuts(): Array<[string, string]> {
  const H = CITATION_LINE_HEAD_CHARS;
  const en = '- **2026-12-10** ', cn = '- 2026年12月10日 ';
  const tail = ` [[${CITED}]] — summary`;
  return [
    ['EN dash run filling the head, then the pipe', `${en}${'-'.repeat(H - en.length)}|${tail}`],
    ['EN dash run past the head, then the pipe', `${en}${'-'.repeat(PAST_HEAD)}|${tail}`],
    ['EN dash run ending in a pipe at the head', `${en}${'-'.repeat(H - en.length - 1)}|${tail}`],
    ['indented EN bullet whose -| ends at the head', `${' '.repeat(H - en.length - 2)}${en}-|${tail}`],
    ['CN dash run filling the head, then the pipe', `${cn}${'-'.repeat(H - cn.length)}|${tail}`],
    ['CN dash run ending in a pipe at the head', `${cn}${'-'.repeat(H - cn.length - 1)}|${tail}`],
  ];
}

for (const kind of testBackends()) {
  describe(`hidden-citation carbon round 12 (${kind})`, () => {
    test(`MUST 1: a head cut at the end of a separator run reads as the whole-body grammar reads the line (${kind})`, async () => {
      await fixture(kind, async () => {
        const judged: Array<[string, number, number]> = [];
        for (const [i, [name, line]] of separatorRunCuts().entries()) {
          const truth = `Intro\n${line}\n  CONTINUATION_CANARY ${i}\nTail line.\n`;
          const slug = `notes/run-cut-${i}`;
          const { id } = await createSegmentedPage(engine, { slug, truth });
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          const streamed = await segmentedHiddenCitationLineTexts(engine, 'default', { id, generation: snap.bodyGeneration! }, async () => true);
          const whole = await hiddenCitationLineTexts(truth, async () => true);
          judged.push([name, whole.size, streamed.size]);
        }
        // The bullet and its indented continuation are one hidden block, whole or streamed.
        expect(judged).toEqual(separatorRunCuts().map(([name]) => [name, 2, 2]));
      });
    }, 300_000);

    test(`MUST 1: a receipt on a segmented page with such a cut withholds its diff once the cited page is revoked (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const grant = async (readers: string[]) => {
          await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: readers } }, { sourceId: 'default' });
          __resetPrivateVisibilityCacheForTests();
        };
        const [, line] = separatorRunCuts()[0]!;
        const slug = 'notes/run-cut-receipt';
        await createSegmentedPage(engine, { slug, truth: `Intro 0\n${SPACER}${line}\n  RUN_CUT_CANARY detail\n${FILLER_600K}` });
        await grant(['fix-owner', 'fix-member']);
        const edited = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Intro 0', new_text: 'Intro 1' }], request_id: randomUUID() });
        expect([edited.isError, edited.code ?? null]).toEqual([false, null]);
        // Before the revocation the diff is already withheld, fail-closed: the bullet's source sits past the scanned
        // head, so the streamed scan cannot see that the reader may read it (the named availability cost).
        const granted = await receiptDiff(member, String(edited.body.request_id));
        expect([granted.includes('[hidden]'), granted.includes('Intro 1')]).toEqual([true, false]);
        // After it the diff stays withheld; on 10bad665d1 it was served even then.
        await grant(['fix-owner']);
        const diff = await receiptDiff(member, String(edited.body.request_id));
        expect([diff.includes('[hidden]'), diff.includes('Intro 1')]).toEqual([true, false]);
      });
    }, 300_000);

    test(`MUST 2: a citation in a source the caller cannot read answers alike for an existing and a missing page (${kind})`, async () => {
      await fixture(kind, async () => {
        const narrow = await memberAuth('fix-member');
        await engine.putPage('notes/guess-real', { type: 'note', title: 'Real', compiled_truth: 'Exists in the other source.', timeline: '', frontmatter: {} }, { sourceId: OTHER });
        const seen: unknown[][] = [];
        for (const [name, target] of [['real', `${OTHER}:notes/guess-real`], ['missing', `${OTHER}:notes/guess-missing`]] as const) {
          const slug = `notes/probe-${name}`;
          await citingPage(slug, `[[${target}]] [[notes/public-anchor]]`, 'PROBE');
          seen.push([name, await tailSha(narrow, slug), await appendDigest(narrow, slug)]);
        }
        expect(seen).toEqual([['real', undefined, null], ['missing', undefined, null]]);
        // Control: a reader granted the other source reads the existing page's citation.
        const wide = await memberAuth('fix-member', { sources: ['default', OTHER] });
        expect(String(await tailSha(wide, 'notes/probe-real'))).toMatch(HEX);
      });
    }, 180_000);

    test(`MUST 2: a bullet citing several pages is hidden when any of them is hidden (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const owner = await memberAuth('fix-owner');
        const slug = 'notes/two-targets';
        const line = await citingPage(slug, `[[notes/public-anchor]] [[${CITED}]]`, 'TWO_TARGET_SUMMARY');
        expect([await tailSha(member, slug), await appendDigest(member, slug)]).toEqual([undefined, null]);
        const over = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: '' }], request_id: randomUUID() });
        expect([over.isError, over.code]).toEqual([true, 'edit_no_match']);
        // Controls: the owner reads both pages; a bullet whose pages are all readable keeps its digest.
        expect(String(await tailSha(owner, slug))).toMatch(HEX);
        await citingPage('notes/two-public', '[[notes/public-anchor]] [[notes/public-two]]', 'TWO_PUBLIC_SUMMARY');
        expect(String(await tailSha(member, 'notes/two-public'))).toMatch(HEX);
        expect(String(await appendDigest(member, 'notes/two-public'))).toMatch(HEX);
      });
    }, 180_000);

    test(`MUST 2: an alias in a source the caller reads is still followed to its page (${kind})`, async () => {
      await fixture(kind, async () => {
        const wide = await memberAuth('fix-member', { sources: ['default', OTHER] });
        await engine.putPage('notes/cross-private', { type: 'note', title: 'Cross private', compiled_truth: 'Owner-only.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: OTHER });
        await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'notes/old-public', 'notes/cross-public'), ($1, 'notes/old-private', 'notes/cross-private')`, [OTHER]);
        await citingPage('notes/alias-public', `[[${OTHER}:notes/old-public]]`, 'ALIAS_PUBLIC');
        await citingPage('notes/alias-private', `[[${OTHER}:notes/old-private]]`, 'ALIAS_PRIVATE');
        expect(String(await tailSha(wide, 'notes/alias-public'))).toMatch(HEX);
        expect(String(await appendDigest(wide, 'notes/alias-public'))).toMatch(HEX);
        expect([await tailSha(wide, 'notes/alias-private'), await appendDigest(wide, 'notes/alias-private')]).toEqual([undefined, null]);
      });
    }, 180_000);

    test(`MUST 3.1: a no-grant caller on a federated brain reads a cited source exactly as its get_page does (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner');
        const { allowedSources: _granted, ...noGrant } = owner;
        const ctx = { engine, remote: true, transport: 'http', auth: noGrant, sourceId: 'default', takesHoldersAllowList: ['world'], localFederatedSourceIds: ['default', OTHER] };
        const read = await dispatchToolCall(engine, 'get_page', { slug: 'notes/cross-public', source_id: OTHER }, ctx as never);
        expect(read.isError === true).toBe(false);
        const cites = tailDigestCites(ctx as never, { source_id: 'default', slug: 'notes/cross-parent' });
        expect(await cites!.hidden('notes/cross-public', OTHER)).toBe(false);
        // Control: without the federated set, the same caller's get_page refuses the source, and so does the guard.
        const scalar = { ...ctx, localFederatedSourceIds: undefined };
        const refused = await dispatchToolCall(engine, 'get_page', { slug: 'notes/cross-public', source_id: OTHER }, scalar as never);
        expect(refused.isError).toBe(true);
        expect(await tailDigestCites(scalar as never, { source_id: 'default', slug: 'notes/cross-parent' })!.hidden('notes/cross-public', OTHER)).toBe(true);
      });
    }, 180_000);

    test(`MUST 3.2: a stored stdio writer reads the federated sources its grant ceiling allows (${kind})`, async () => {
      await fixture(kind, async () => {
        await engine.executeRaw(`UPDATE sources SET config = '{"federated": true}'::jsonb WHERE id = $1`, [OTHER]);
        const writer = async (sourceIds: string[]) => {
          const local = { id: randomUUID(), credential: randomUUID().repeat(2), lane: 'stdio' as const };
          await registerLocalWriterValue(engine, local, { sourceIds, operations: null, scopes: ['read', 'write'], slugPrefixes: null });
          return writerCannotRead(engine, storedAuthority({ principal: { kind: 'local_stdio', id: local.id } }, { stdioMember: 'fix-owner' }));
        };
        expect(await (await writer(['*']))('notes/cross-public', OTHER)).toBe(false);
        // Controls: a ceiling that omits the source, and an unfederated source, read nothing there.
        expect(await (await writer(['default']))('notes/cross-public', OTHER)).toBe(true);
        await engine.executeRaw(`UPDATE sources SET config = '{}'::jsonb WHERE id = $1`, [OTHER]);
        expect(await (await writer(['*']))('notes/cross-public', OTHER)).toBe(true);
      });
    }, 180_000);

    test(`MUST 3.3: an archived source reads as hidden to a reader and a stored writer whose grant names it (${kind})`, async () => {
      await fixture(kind, async () => {
        const wide = await memberAuth('fix-member', { sources: ['default', OTHER] });
        const slug = 'notes/archived-parent';
        const line = await citingPage(slug, `[[${OTHER}:notes/cross-public]]`, 'ARCHIVED_SUMMARY');
        expect(String(await tailSha(wide, slug))).toMatch(HEX);
        await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [OTHER]);
        const read = await call(wide, 'get_page', { slug: 'notes/cross-public', source_id: OTHER });
        expect(read.isError).toBe(true);
        expect([await tailSha(wide, slug), await appendDigest(wide, slug)]).toEqual([undefined, null]);
        const over = await call(wide, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: '' }], request_id: randomUUID() });
        expect([over.isError, over.code]).toEqual([true, 'edit_no_match']);
      });
    }, 180_000);

    test(`MUST 3.3: a deleted OAuth client's stored grant reads no other source (${kind})`, async () => {
      await fixture(kind, async () => {
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const client = await provider.registerClientManual(`c12-client-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
        await bindCredential(engine, { kind: 'client', id: client.clientId }, { member: 'fix-member' });
        await engine.executeRaw('UPDATE oauth_clients SET federated_read = $2::text[] WHERE client_id = $1', [client.clientId, ['default', OTHER]]);
        const cannotRead = () => writerCannotRead(engine, storedAuthority({ principal: { kind: 'oauth_client', id: client.clientId } }))('notes/cross-public', OTHER);
        expect(await cannotRead()).toBe(false);
        await engine.executeRaw('UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1', [client.clientId]);
        expect(await cannotRead()).toBe(true);
      });
    }, 180_000);

    test(`MUST 4: a stored audience write whose may_act_for was revoked keeps no owner privacy (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner', { mayActFor: ['member:fix-owner'] });
        const audience = ['member:fix-owner'];
        const authority = storedAuthority(owner, { actingFor: audience });
        expect(await writerCannotRead(engine, authority)(OWNER_PRIVATE)).toBe(false);
        await bindCredential(engine, { kind: 'token', id: String((owner.principal as { id: string }).id) }, { member: 'fix-owner', mayActFor: [] });
        expect(await writerCannotRead(engine, authority)(OWNER_PRIVATE)).toBe(true);
      });
    }, 180_000);

    test(`r13 MUST A: a link label or URL in a readable citation never adds a spurious hidden target (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const seen: unknown[][] = [];
        const readable: Array<[string, string]> = [
          ['markdown link label', '[on/off toggle](notes/public-anchor.md)'],
          ['URL before a wikilink', 'https://example.com/foo/bar [[notes/public-anchor]]'],
          ['lone bare path to a live page', 'notes/public-anchor'],
        ];
        for (const [i, [name, source]] of readable.entries()) {
          const slug = `notes/spurious-${i}`;
          const line = await citingPage(slug, source, `SPURIOUS_${i}`);
          const edit = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} edited` }], request_id: randomUUID() });
          seen.push([name, HEX.test(String(await tailSha(member, slug))), HEX.test(String(await appendDigest(member, slug))), edit.isError]);
        }
        expect(seen).toEqual(readable.map(([name]) => [name, true, true, false]));
        // The missing-equals-unreadable rule holds: a lone bare path to no page, and a bare path beside an authored
        // link that names no page or a hidden one (Capy 01M9HF1KZTMX36BMSVQQA8XZSG), all read as hidden.
        const hiddenSeen: unknown[][] = [];
        for (const [i, source] of ['notes/missing-page', `[[notes/public-anchor]] ${CITED}`, '[[notes/public-anchor]] see ops/missing-thing'].entries()) {
          const slug = `notes/still-hidden-${i}`;
          await citingPage(slug, source, `STILL_HIDDEN_${i}`);
          hiddenSeen.push([source, await tailSha(member, slug), await appendDigest(member, slug)]);
        }
        expect(hiddenSeen).toEqual([['notes/missing-page', undefined, null], [`[[notes/public-anchor]] ${CITED}`, undefined, null],
          ['[[notes/public-anchor]] see ops/missing-thing', undefined, null]]);
      });
    }, 180_000);

    test(`capy-r17 (2), Capy 01M9HF1KZTMX36BMSVQQA8XZSG: a bare path beside an authored link answers alike missing and hidden; a labelled readable page refuses nothing (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        // Capy's repro: the member edits the canary on a line whose bare path names no page, or a page it cannot read.
        const probes: unknown[][] = [];
        for (const [i, guess] of ['notes/guess-missing', CITED].entries()) {
          const slug = `notes/bare-beside-${i}`;
          await citingPage(slug, `[Anchor](notes/public-anchor.md) ${guess}`, 'PROBE_MARKER');
          const edit = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'PROBE_MARKER', new_text: 'PROBE_EDITED' }], request_id: randomUUID() });
          probes.push([edit.isError, edit.code ?? null, await tailSha(member, slug), await appendDigest(member, slug)]);
        }
        expect(probes).toEqual([[true, 'edit_no_match', undefined, null], [true, 'edit_no_match', undefined, null]]);
        // A readable page named only in a link label, the link naming no page here: no target, so nothing is refused.
        const labelled: Array<[string, string]> = [
          ['web link', '[notes/public-anchor](https://example.com)'],
          ['mail link', '[notes/public-anchor](mailto:someone@example.com)'],
          ['ftp link', '[notes/public-anchor](ftp://example.com/x)'],
        ];
        const seen: unknown[][] = [];
        for (const [i, [name, source]] of labelled.entries()) {
          const slug = `notes/labelled-${i}`;
          const line = await citingPage(slug, source, `LABELLED_${i}`);
          const edit = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} edited` }], request_id: randomUUID() });
          seen.push([name, HEX.test(String(await tailSha(member, slug))), HEX.test(String(await appendDigest(member, slug))), edit.isError]);
        }
        expect(seen).toEqual(labelled.map(([name]) => [name, true, true, false]));
        // An internal link the extractor cannot read keeps the missing-equals-unreadable rule (carbon r14 MUST 1).
        await citingPage('notes/labelled-unread', '[notes/public-anchor](notes/missing.md "title")', 'LABELLED_UNREAD');
        expect([await tailSha(member, 'notes/labelled-unread'), await appendDigest(member, 'notes/labelled-unread')]).toEqual([undefined, null]);
      });
    }, 180_000);

    test(`r13 MUST B: a stdio writer bound to a member never reads another member's personal source (${kind})`, async () => {
      await fixture(kind, async () => {
        await addMember(engine, 'fix-alice');
        await engine.executeRaw(`UPDATE sources SET config = '{"federated": true}'::jsonb WHERE id = $1`, [OTHER]);
        await bindMemberSource(engine, 'fix-alice', OTHER);
        const writer = async (stdioMember: string) => {
          const local = { id: randomUUID(), credential: randomUUID().repeat(2), lane: 'stdio' as const };
          await registerLocalWriterValue(engine, local, { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null });
          return writerCannotRead(engine, storedAuthority({ principal: { kind: 'local_stdio', id: local.id } }, { stdioMember }));
        };
        expect(await (await writer('fix-member'))('notes/cross-public', OTHER)).toBe(true);
        // Controls: the source's own member and the owner read it.
        expect(await (await writer('fix-alice'))('notes/cross-public', OTHER)).toBe(false);
        expect(await (await writer('fix-owner'))('notes/cross-public', OTHER)).toBe(false);
      });
    }, 180_000);

    test(`r13 MUST C: a guessed hidden continuation in the writer's own prose gives the same receipt, right or wrong (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const SECRET = '  SECRET_DETAIL_LINE';
        const WRONG = '  WRONG_DETAIL_LINE';
        const seen: unknown[][] = [];
        // Placed after a prose line (the hunk is anchored), and after three indented lines (the hunk opens mid-block).
        for (const [shape, before] of [['anchored', ''], ['mid-block', '  own a\n  own b\n  own c\n']] as const) {
          const diffs: string[] = [];
          for (const [name, guess] of [['right', SECRET], ['wrong', WRONG]] as const) {
            const slug = `notes/oracle-receipt-${shape}-${name}`;
            await engine.putPage(slug, { type: 'note', title: slug, timeline: '', frontmatter: {},
              compiled_truth: `Intro line\n- **2026-12-10** | [[${CITED}]] — summary\n${SECRET}\n${SPACER}Spacer e\nProse para\nNeighbor\nTail line.` }, { sourceId: 'default' });
            const placed = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Prose para', new_text: `Prose para\n${before}${guess}` }], request_id: randomUUID() });
            expect([placed.isError, placed.code ?? null]).toEqual([false, null]);
            const next = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Neighbor', new_text: 'Neighbor 2' }], request_id: randomUUID() });
            expect([next.isError, next.code ?? null]).toEqual([false, null]);
            diffs.push((await receiptDiff(member, String(next.body.request_id))).replaceAll(guess, '  GUESS').replaceAll(slug, 'SLUG'));
          }
          seen.push([shape, diffs[0] === diffs[1], diffs[0]!.includes('[hidden]')]);
        }
        expect(seen).toEqual([['anchored', true, false], ['mid-block', true, true]]);
      });
    }, 180_000);

    test(`r13 MUST D: a guessed copy of a leading hidden block never lets an edit merge the real one (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const HIDDEN = `- **2026-12-10** | [[${CITED}]] — summary\n  SECRET_DETAIL_LINE`;
        const truth = `${HIDDEN}\nVisible line.`;
        const seen: unknown[][] = [];
        for (const [name, guess] of [['right', HIDDEN], ['wrong', `- **2026-12-10** | [[${CITED}]] — summary\n  WRONG_DETAIL_LINE`]] as const) {
          const slug = `notes/oracle-copy-${name}`;
          await engine.putPage(slug, { type: 'note', title: slug, timeline: '', frontmatter: {}, compiled_truth: truth }, { sourceId: 'default' });
          const merge = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: '---\n\n', new_text: `---\n\n${guess}\nMERGED ` }], request_id: randomUUID() });
          const stored = (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
          seen.push([name, merge.isError, merge.code ?? null, stored === truth]);
        }
        // The real block stays its own protected citation either way: the stored body is unchanged.
        expect(seen).toEqual([['right', true, 'edit_protected_span', true], ['wrong', true, 'edit_protected_span', true]]);
        // Control: an edit there that keeps the hidden block on its own line is accepted.
        const slug = 'notes/oracle-copy-right';
        const kept = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: '---\n\n', new_text: '---\n\nNote line.\n' }], request_id: randomUUID() });
        expect([kept.isError, kept.code ?? null]).toEqual([false, null]);
      });
    }, 180_000);

    test(`r14 MUST 1: an external URL or link, or a nested label, names no page; missing and hidden targets still hide (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const readable: Array<[string, string]> = [
          ['bare external URL', 'https://example.com/notes/public-anchor'],
          ['external markdown link', '[Web article](https://example.com/notes/public-anchor)'],
          ['nested-bracket label', '[see [on/off] tag](notes/public-anchor.md)'],
          ['hidden slug as a markdown label', `[${CITED}](notes/public-anchor.md)`],
          ['hidden slug inside a URL', `https://example.com/${CITED} [[notes/public-anchor]]`],
        ];
        const seen: unknown[][] = [];
        for (const [i, [name, source]] of readable.entries()) {
          const slug = `notes/r14-readable-${i}`;
          const line = await citingPage(slug, source, `R14_READABLE_${i}`);
          const edit = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} edited` }], request_id: randomUUID() });
          seen.push([name, HEX.test(String(await tailSha(member, slug))), HEX.test(String(await appendDigest(member, slug))), edit.isError]);
        }
        expect(seen).toEqual(readable.map(([name]) => [name, true, true, false]));
        const hiddenSources = ['[x](notes/missing.md)', `https://example.com/x ${CITED}`, `[see [x] tag](${CITED}.md)`];
        const hiddenSeen: unknown[][] = [];
        for (const [i, source] of hiddenSources.entries()) {
          const slug = `notes/r14-hidden-${i}`;
          await citingPage(slug, source, `R14_HIDDEN_${i}`);
          hiddenSeen.push([source, await tailSha(member, slug), await appendDigest(member, slug)]);
        }
        expect(hiddenSeen).toEqual(hiddenSources.map(source => [source, undefined, null]));
      });
    }, 180_000);

    test(`r14 MUST 2: a later hunk inside a revoked citation's continuation is blanked at the request's own revision (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const owner = await memberAuth('fix-owner');
        const grant = async (readers: string[]) => {
          await engine.putPage('notes/revocable', { type: 'note', title: 'Revocable', compiled_truth: 'Revocable synthetic content.', timeline: '', frontmatter: { readable_by: readers } }, { sourceId: 'default' });
          __resetPrivateVisibilityCacheForTests();
        };
        const cont = 'ABCDEFGHIJ'.split('').map(x => `  CONT_${x}`).join('\n');
        const twoHunks = async (auth: Auth, slug: string, cited: string) => {
          const bullet = `- **2026-12-10** | [[${cited}]] — summary`;
          await engine.putPage(slug, { type: 'note', title: slug, timeline: '', frontmatter: {}, compiled_truth: `Intro line\n${bullet}\n${cont}\nTail line.` }, { sourceId: 'default' });
          const edit = await call(auth, 'edit_page', { slug, expected_revision: await revisionOf(slug),
            edits: [{ old_text: bullet, new_text: 'Plain text now' }, { old_text: '  CONT_I', new_text: '  CONT_I edited' }], request_id: randomUUID() });
          expect([edit.isError, edit.code ?? null]).toEqual([false, null]);
          return String(edit.body.request_id);
        };
        // Hunk 1 (the bullet replaced, then CONT_A to C) and hunk 2 (CONT_F to J, around the CONT_I edit).
        const quoted = (diff: string) => ['A', 'B', 'C', 'F', 'G', 'H', 'J'].map(x => diff.includes(`CONT_${x}`));
        await grant(['fix-owner', 'fix-member']);
        const requestId = await twoHunks(member, 'notes/r14-two-hunks', 'notes/revocable');
        // While the member may read the cited page, its receipt is master's diff.
        const allowed = await receiptDiff(member, requestId);
        expect([quoted(allowed), allowed.includes('[hidden]')]).toEqual([Array(7).fill(true), false]);
        await grant(['fix-owner']);
        const revoked = await receiptDiff(member, requestId);
        expect([quoted(revoked), revoked.includes('[hidden]')]).toEqual([Array(7).fill(false), true]);
        // The owner's own receipt of the same shape, citing a page only it reads, is unredacted.
        const ownDiff = await receiptDiff(owner, await twoHunks(owner, 'notes/r14-owner-two-hunks', CITED));
        expect([quoted(ownDiff), ownDiff.includes('[hidden]')]).toEqual([Array(7).fill(true), false]);
      });
    }, 180_000);
  });
}

test('r14 NOTE 2: no section edit moves a hidden block off its line start', () => {
  const HIDDEN = `- **2026-12-10** | [[${CITED}]] — summary\n  SECRET_DETAIL_LINE`;
  const hidden = new Set(citationBlocks(HIDDEN).map(block => block.source));
  const FENCE = `${TAKES_FENCE_BEGIN}\n| # | claim | kind | who |\n|---|---|---|---|\n| 1 | a hunch | hunch | brain |\n${TAKES_FENCE_END}`;
  const truths: Array<[string, string]> = [
    ['at the start of the body', `${HIDDEN}\n## A\n\nBody a.\n## B\n\nBody b.`],
    ['after a fence and a newline', `Lead.\n${FENCE}\n${HIDDEN}\n## A\n\nBody a.\n## B\n\nBody b.`],
    ['run onto a fence end', `Lead.\n${FENCE}${HIDDEN}\n## A\n\nBody a.\n## B\n\nBody b.`],
    ['right before a heading', `Lead.\n${HIDDEN}\n## A\n\nBody a.`],
    ['inside a section', `## A\n\nBody a.\n${HIDDEN}\n## B\n\nBody b.`],
    ['after a fence inside a section', `## A\n\n${FENCE}\n${HIDDEN}\n## B\n\nBody b.`],
    ['closing the body', `## A\n\nBody a.\n${HIDDEN}`],
  ];
  const outcomes = new Set<string>();
  const moved: string[] = [];
  for (const [name, truth] of truths) {
    const page = { slug: 'notes/r14-section', source_id: 'default', type: 'note', title: 'Section', frontmatter: {}, compiled_truth: truth, timeline: '' } as unknown as Page;
    const original = serializePageToMarkdown(page, []);
    const before = original[original.indexOf(HIDDEN) - 1];
    for (const heading of ['A', 'B', 'New']) {
      for (const mode of ['replace', 'append', 'prepend'] as const) {
        for (const content of ['X', '', 'X\n', '\nX', 'X\n\n## C\n\nY']) {
          try {
            const out = applyPageSectionEdit(page, [], true, { heading, mode, content, create_if_missing: true }, undefined, undefined, hidden).content;
            outcomes.add('applied');
            const at = out.indexOf(HIDDEN);
            if (at < 0 || out[at - 1] !== before) moved.push(`${name}: ${heading} ${mode} ${JSON.stringify(content)}`);
          } catch (error) {
            outcomes.add(String((error as { code?: unknown }).code));
          }
        }
      }
    }
  }
  expect(moved).toEqual([]);
  // The line-start refusal never answers: every edit applies with the block in place or is refused for another reason.
  expect(outcomes.has('edit_protected_span')).toBe(false);
  expect(outcomes.has('applied')).toBe(true);
});
