/**
 * PR 11321 /ship review m1: the four findings Ember's rulings sent back for a fix (finding 3, the bare-name label
 * existence oracle, is the ruled trade-off the oracle-limits test in carbon-fixbatch pins). Every test is fail-first:
 * red on de3a6013ae, green with its fix, on PGLite and Postgres.
 *
 * Finding 1 (specialist-batched#1): a receipt's segmented hidden-line scan streams the page line by line, holds at
 *   most a bounded head of one line, and runs at most a few scans at once, so a list_write_requests page of receipts
 *   on a large segmented page never holds one whole-page copy per receipt.
 * Finding 2 (specialist-batched#2): a stored writer's read policy names it the owner exactly when its own reads do —
 *   an owner credential with an on_behalf_of audience of the owner alone, and a slug-fenced owner credential, read
 *   the owner's private pages, so their edits and append digests over those citations get master's answer.
 * Finding 4 (red-team#2): a source-qualified citation is judged in the source it names, with the writer's or reader's
 *   own source grant: a granted reader keeps a readable cross-source citation, and the owner's missing-page
 *   exception no longer answers for a real page in another source that its reads refuse.
 * Finding 1, Capy 01M9GRFTXHMGEBDG5W41CXDD4N: a cut line's streamed head is judged exactly as the whole-body citation
 *   grammar judges the whole line. Only a head that can still start a source under that grammar (a pipe separator
 *   present or still possible) reads as a hidden citation when its source sits past the head; a cut dash bullet, a
 *   pipe bullet whose tail past the head is blank, and plain prose name nothing, so their receipts keep the real diff.
 * Finding 5 (red-team#3): an append refusal whose stored request cannot be read back withholds the tail digest
 *   whenever the tail cites anything, instead of falling back to a read check that ignores the hold and the floor.
 *
 * The get_page body:'none' digest guard in src/core/ops/get-page-body.ts (tailDigestCites) is exercised directly and
 * through get_page in the finding 4 tests.
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { CITATION_LINE_HEAD_CHARS, segmentedHiddenCitationLineTexts } from '../src/core/persistence/segmented-citation-lines.ts';
import { tailDigestCites } from '../src/core/ops/get-page-body.ts';
import { hiddenCitationLineTexts } from '../src/core/persistence/page-edit.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const MiB = 1024 * 1024;
const CITED = 'notes/hidden-citation';
const OTHER = 'other-src';
/** A visibility: private page with no reader label: only the owner's relaxed privacy reads it. */
const OWNER_PRIVATE = 'notes/owner-private';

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
  const minted = await mintLegacyToken(engine, { name: `m1-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: sources, takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] }, scopes: ['read', 'write'],
    sourceId: 'default', allowedSources: sources, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) };
}

/** An OAuth client bound to `member` whose grant carries a slug fence (bound_slug_prefixes), verified as a request is. */
async function fencedClientAuth(member: string, prefixes: string[]): Promise<Auth> {
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = await provider().registerClientManual(`m1-fenced-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
  await bindCredential(engine, { kind: 'client', id: client.clientId }, { member });
  await engine.executeRaw('UPDATE oauth_clients SET bound_slug_prefixes = $2::text[] WHERE client_id = $1', [client.clientId, prefixes]);
  const token = (await provider().exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token;
  return await provider().verifyAccessToken(token) as unknown as Auth;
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

/** Characters past the 64 KiB line head a segmented scan holds. */
const PAST_HEAD = 70 * 1024;
/** Short lines that keep the long lines out of the edited line's diff context (a diff quoting them hits the output limit). */
const SPACER = 'Spacer a\nSpacer b\nSpacer c\nSpacer d\n';
/** Lines enough to keep an edited page above the 512 KiB demotion floor, so it stays segmented. */
const FILLER_600K = `${'r'.repeat(1023)}\n`.repeat(600);

const revisionOf = async (slug: string, sourceId = 'default') => (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
const HEX = /^[0-9a-f]{64}$/;

/** A page whose short body is one intro line, then one citation bullet of `source`, then a tail line. */
async function citingPage(slug: string, source: string, canary: string): Promise<string> {
  const line = `- **2026-12-10** | ${source} — ${canary}`;
  await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n${line}\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
  return line;
}

/**
 * Owner and member edit the intro line of a segmented page and of an inline page that both carry `lines` (each line
 * ending in a newline); each reads its own receipt. Neither diff is redacted, and the changed lines served match
 * across storages: the segmented scan reads the lines as the whole-body grammar does.
 */
async function expectRealReceiptsInlineAndSegmented(prefix: string, lines: string): Promise<void> {
  const owner = await memberAuth('fix-owner');
  const member = await memberAuth('fix-member');
  const truth = `Intro 0\n${SPACER}${lines}${FILLER_600K}`;
  await createSegmentedPage(engine, { slug: `${prefix}-seg`, truth });
  await engine.putPage(`${prefix}-inline`, { type: 'note', title: `${prefix}-seg`, timeline: '', compiled_truth: truth, frontmatter: {} }, { sourceId: 'default' });
  // The diff's changed lines, as served: a redaction blanks them. Context and headers differ by storage (the
  // slug, the serialized frontmatter an inline write adds, segment-relative numbers), so they are not compared.
  const contentOf = (diff: string) => diff.split('\n').filter(line => /^[+-]/.test(line) && !/^(?:--- a\/|\+\+\+ b\/)/.test(line));
  const served: Record<string, string[]> = {};
  // Each writer reads its own receipt (a receipt is its writer's): the member's edit, then the owner's.
  for (const slug of [`${prefix}-seg`, `${prefix}-inline`]) {
    for (const [i, [who, writer]] of ([['member', member], ['owner', owner]] as const).entries()) {
      const edited = await call(writer, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: `Intro ${i}`, new_text: `Intro ${i + 1}` }], request_id: randomUUID() });
      expect([slug, who, edited.isError, edited.code ?? null]).toEqual([slug, who, false, null]);
      const diff = await receiptDiff(writer, String(edited.body.request_id));
      expect([slug, who, diff.includes(`-Intro ${i}\n+Intro ${i + 1}`), diff.includes('[hidden]')]).toEqual([slug, who, true, false]);
      served[`${slug}:${who}`] = contentOf(diff);
    }
  }
  const [storage] = await engine.executeRaw<{ seg: string; inline: string }>(
    `SELECT max(body_storage) FILTER (WHERE slug = '${prefix}-seg') AS seg, max(body_storage) FILTER (WHERE slug = '${prefix}-inline') AS inline FROM pages`);
  expect([storage!.seg, storage!.inline]).toEqual(['segmented', 'inline']);
  // The same content gives the same redaction on either storage: none.
  expect(served[`${prefix}-seg:member`]).toEqual(served[`${prefix}-inline:member`]);
  expect(served[`${prefix}-seg:owner`]).toEqual(served[`${prefix}-inline:owner`]);
}

for (const kind of testBackends()) {
  describe(`hidden-citation review m1 (${kind})`, () => {

    test(`finding 1: the segmented hidden-line scan streams, holds a bounded line head and stops at the first hidden block when asked (${kind})`, async () => {
      await fixture(kind, async () => {
        // A hidden citation opens the page; ~10 MiB of filler lines follow (three read batches). The old scan read
        // every segment into one joined string before it judged the first citation.
        // Each filler line is numbered: segments with equal bytes share one stored text (one hash), and a batch
        // returns it once, so identical filler would read as a fraction of its length.
        const filler = Array.from({ length: 10 * 1024 }, (_, i) => `${String(i).padStart(8, '0')}${'f'.repeat(1015)}\n`).join('');
        const huge = `- **2026-12-10** | ${CITED} — HUGE_LINE_CANARY ${'h'.repeat(2 * MiB)}`;
        const slug = 'notes/stream-scan';
        await createSegmentedPage(engine, { slug, truth: `Intro\n- **2026-12-10** | ${CITED} — early-summary\n${filler}${huge}\n` });
        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        const page = { id: snap.page.id!, generation: snap.bodyGeneration! };
        let read = 0;
        const original = engine.readSegmentTexts.bind(engine);
        const spy = spyOn(engine, 'readSegmentTexts').mockImplementation(async (sourceId, hashes) => {
          const texts = await original(sourceId, hashes);
          for (const text of texts.values()) read += text.length;
          return texts;
        });
        try {
          let readAtFirstHidden = -1;
          const lines = await segmentedHiddenCitationLineTexts(engine, 'default', page, async () => {
            if (readAtFirstHidden < 0) readAtFirstHidden = read;
            return true;
          });
          const total = read;
          expect(spy).toHaveBeenCalled();
          expect(total).toBeGreaterThan(10 * MiB);
          // Streaming: the first citation is judged after the first batch, not after the whole page.
          expect(readAtFirstHidden).toBeGreaterThan(0);
          expect(readAtFirstHidden).toBeLessThan(total);
          // Both hidden blocks are reported; the 2 MiB line is held as a bounded head, never whole.
          expect([...lines].some(line => line.includes('early-summary'))).toBe(true);
          expect([...lines].some(line => line.includes('HUGE_LINE_CANARY'))).toBe(true);
          expect(Math.max(...[...lines].map(line => line.length))).toBeLessThan(128 * 1024);
          // `any` stops at the first hidden block: the rest of the page is never read.
          read = 0;
          const first = await segmentedHiddenCitationLineTexts(engine, 'default', page, async () => true, { any: true });
          expect(first.size).toBeGreaterThan(0);
          expect(read).toBeLessThan(total);
        } finally {
          spy.mockRestore();
        }
      });
    }, 300_000);

    test(`finding 1: list_write_requests runs a bounded number of segmented receipt scans at once (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        const slug = 'notes/receipts-seg';
        // 1.5 MiB: above the 512 KiB demotion floor, so every edit keeps the page segmented and each receipt scans it.
        await createSegmentedPage(engine, { slug, truth: `Intro 0\n${`${'r'.repeat(1023)}\n`.repeat(1536)}` });
        for (let i = 0; i < 12; i++) {
          const edited = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: `Intro ${i}`, new_text: `Intro ${i + 1}` }], request_id: randomUUID() });
          expect([edited.isError, edited.code ?? null]).toEqual([false, null]);
        }
        // The edits' background projections read the same segments; stop the consumer so only the receipt scans count.
        await disposePersistenceConsumer(engine);
        let active = 0, peak = 0, calls = 0;
        const original = engine.readSegmentTexts.bind(engine);
        const spy = spyOn(engine, 'readSegmentTexts').mockImplementation(async (sourceId, hashes) => {
          calls++; active++; peak = Math.max(peak, active);
          try {
            await new Promise(resolve => setTimeout(resolve, 25));
            return await original(sourceId, hashes);
          } finally { active--; }
        });
        try {
          const listed = await call(member, 'list_write_requests', { limit: 50 });
          expect(listed.isError).toBe(false);
          expect((listed.body.requests as unknown[]).length).toBeGreaterThanOrEqual(12);
        } finally {
          spy.mockRestore();
        }
        expect(calls).toBeGreaterThanOrEqual(12);
        expect(peak).toBeLessThanOrEqual(4);
      });
    }, 300_000);

    test(`finding 1, Capy cut: the streamed head judges each cut line as the whole-body grammar does (${kind})`, async () => {
      await fixture(kind, async () => {
        // [case, line, whether the whole-body grammar reads it as a hidden citation when every source is hidden]
        const cases: Array<[string, string, boolean]> = [
          ['dash bullet', `- **2026-12-10** - DASH ${'d'.repeat(PAST_HEAD)}`, false],
          ['en-dash bullet naming a slug', `- **2026-12-10** – ${CITED} — ${'d'.repeat(PAST_HEAD)}`, false],
          ['CN dash bullet', `- 2026年12月10日 - ${'d'.repeat(PAST_HEAD)}`, false],
          ['pipe bullet without a delimiter', '- **2026-12-10** | plain summary', false],
          ['pipe bullet whose tail past the head is blank', `- **2026-12-10** | plain summary${' '.repeat(PAST_HEAD)}`, false],
          ['dated line whose separator is closed without a pipe', `- **2026-12-10** -${' '.repeat(PAST_HEAD)}| ${CITED} — x`, false],
          ['prose line', 'p'.repeat(PAST_HEAD), false],
          ['pipe bullet with its source in the head', `- **2026-12-10** | ${CITED} — ${'h'.repeat(PAST_HEAD)}`, true],
          ['pipe bullet with its delimiter past the head', `- **2026-12-10** | ${CITED} (${'x'.repeat(PAST_HEAD)}) — summary`, true],
          ['CN pipe bullet with its delimiter past the head', `- 2026年12月10日 | ${CITED} (${'x'.repeat(PAST_HEAD)}) — summary`, true],
          ['pipe bullet behind an indent longer than the head', `${' '.repeat(PAST_HEAD)}- **2026-12-10** | ${CITED} — summary`, true],
          ['separator past the head', `- **2026-12-10**${' '.repeat(PAST_HEAD)}| ${CITED} — summary`, true],
          // Capy pipe: a run of separators with no date before it never becomes a dated bullet, cut or whole.
          ['bare pipe run, then text', `${'|'.repeat(PAST_HEAD)} text`, false],
          ['bare dash run, then text', `${'-'.repeat(PAST_HEAD)} text`, false],
          ['bare en and em dash run, then text', `${'–—'.repeat(PAST_HEAD / 2)} text`, false],
          ['dash bullet of a bare pipe run', `- ${'|'.repeat(PAST_HEAD)} ${CITED} — x`, false],
          ['undated bold before a pipe run', `- **note** ${'|'.repeat(PAST_HEAD)} ${CITED} — x`, false],
          ['unbolded EN date before a pipe run', `- 2026-12-10 ${'|'.repeat(PAST_HEAD)} ${CITED} — x`, false],
          ['CN date before a pipe run past the head', `- 2026年12月10日 ${'|'.repeat(PAST_HEAD)} ${CITED} — x`, true],
          // A head cut inside the date (a long indent first) may still become a dated pipe bullet: it stays fail-closed.
          ['cut inside the EN date', `${' '.repeat(CITATION_LINE_HEAD_CHARS - 5)}- **2026-12-10** | ${CITED} — summary`, true],
          ['cut inside the CN date', `${' '.repeat(CITATION_LINE_HEAD_CHARS - 8)}- 2026年12月10日 | ${CITED} — summary`, true],
        ];
        const judged: Array<[string, boolean, boolean]> = [];
        for (const [i, [name, line]] of cases.entries()) {
          const truth = `Intro\n${line}\nTail line.\n`;
          const slug = `notes/cut-case-${i}`;
          const { id } = await createSegmentedPage(engine, { slug, truth });
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          const streamed = await segmentedHiddenCitationLineTexts(engine, 'default', { id, generation: snap.bodyGeneration! }, async () => true);
          const whole = await hiddenCitationLineTexts(truth, async () => true);
          judged.push([name, whole.size > 0, streamed.size > 0]);
        }
        expect(judged).toEqual(cases.map(([name, , hidden]) => [name, hidden, hidden]));
      });
    }, 300_000);

    test(`finding 1, Capy cut: a cut dash bullet and an undelimited pipe bullet keep the real receipt diff, inline and segmented alike (${kind})`, async () => {
      await fixture(kind, async () => {
        await expectRealReceiptsInlineAndSegmented('notes/cut', `- **2026-12-10** - DASH_CUT ${'d'.repeat(PAST_HEAD)}\n- **2026-12-10** | PIPE_NO_DELIMITER plain summary\n`);
      });
    }, 300_000);

    test(`capy-r17 (4), Capy 01M9GRFTXHMGEBDG5W41CXDD4N: past 64K, a sourceless dash bullet reads as no citation and only a pipe bullet stays fail-closed (${kind})`, async () => {
      await fixture(kind, async () => {
        // Capy's shapes, each longer than the 64K line head: dash bullets that name no source, and a pipe bullet
        // with no source delimiter anywhere. Only a separator that holds '|' can still start a source past the head.
        const emDash = `- **2026-01-01** — EM_DASH_SOURCELESS ${'e'.repeat(PAST_HEAD)}`;
        const enDash = `- **2026-01-01** – EN_DASH_SOURCELESS ${'n'.repeat(PAST_HEAD)}`;
        const pipe = `- **2026-01-01** | PIPE_NO_DELIMITER ${'p'.repeat(PAST_HEAD)}`;
        const truth = `Intro\n${emDash}\n${enDash}\n${pipe}\nTail line.\n`;
        const { id } = await createSegmentedPage(engine, { slug: 'notes/sourceless-long', truth });
        const snap = (await engine.readPageSnapshot('notes/sourceless-long', { sourceId: 'default' }))!;
        const streamed = await segmentedHiddenCitationLineTexts(engine, 'default', { id, generation: snap.bodyGeneration! }, async () => true);
        // The pipe bullet's delimiter could sit past the head, so its head alone is judged hidden; the dash bullets never.
        expect([...streamed]).toEqual([pipe.slice(0, CITATION_LINE_HEAD_CHARS)]);
        expect((await hiddenCitationLineTexts(`Intro\n${emDash}\n${enDash}\nTail line.\n`, async () => true)).size).toBe(0);
        // The receipts of a segmented page holding the dash bullets keep the real diff, as the same page inline does.
        await expectRealReceiptsInlineAndSegmented('notes/sourceless-dash', `${emDash}\n${enDash}\n`);
      });
    }, 300_000);

    test(`finding 1, Capy pipe: a bare separator run is no open pipe head and keeps the real receipt diff, inline and segmented alike (${kind})`, async () => {
      await fixture(kind, async () => {
        // A run of pipes or dashes, then text: no date, so the whole-body grammar reads no citation at any length.
        // The 5K runs fit the line head; the PAST_HEAD runs are cut by it.
        await expectRealReceiptsInlineAndSegmented('notes/bare-run', [
          `${'|'.repeat(5 * 1024)} PIPE_RUN_5K text`, `${'-'.repeat(5 * 1024)} DASH_RUN_5K text`,
          `${'|'.repeat(PAST_HEAD)} PIPE_RUN_CUT text`, `${'-'.repeat(PAST_HEAD)} DASH_RUN_CUT text`,
        ].map(line => `${line}\n`).join(''));
      });
    }, 300_000);

    test(`finding 1, Capy cut: a cut pipe bullet whose source is hidden stays hidden (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner');
        const member = await memberAuth('fix-member');
        const grant = async (readers: string[]) => {
          await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: readers } }, { sourceId: 'default' });
          __resetPrivateVisibilityCacheForTests();
        };
        // Two cut pipe bullets of the hidden page: one names its source in the head; one carries its delimiter past
        // the head in a parenthesized aside (the grammar skips delimiters inside brackets), so the scan cannot name
        // its source and reads it as hidden — the fail-closed judgment the grammar allows, since a pipe bullet admits
        // a source.
        const pages = {
          'notes/cut-hidden-head': `Intro 0\n${SPACER}- **2026-12-10** | [[${CITED}]] — CUT_HEAD_CANARY ${'x'.repeat(PAST_HEAD)}\n${FILLER_600K}`,
          'notes/cut-hidden-past': `Intro 0\n${SPACER}- **2026-12-10** | [[${CITED}]] (${'x'.repeat(PAST_HEAD)}) — CUT_PAST_CANARY\n${FILLER_600K}`,
        };
        const citesHidden = async (source: string) => source.startsWith(`[[${CITED}]]`);
        for (const [slug, truth] of Object.entries(pages)) {
          await createSegmentedPage(engine, { slug, truth });
          // The member reads the cited page when it edits the intro line; once the grant is revoked, its own receipt
          // withholds the diff.
          await grant(['fix-owner', 'fix-member']);
          const edited = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Intro 0', new_text: 'Intro 1' }], request_id: randomUUID() });
          expect([slug, edited.isError, edited.code ?? null]).toEqual([slug, false, null]);
          await grant(['fix-owner']);
          const memberDiff = await receiptDiff(member, String(edited.body.request_id));
          expect([slug, memberDiff.includes('[hidden]'), memberDiff.includes('Intro 1')]).toEqual([slug, true, false]);
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          const page = { id: snap.page.id!, generation: snap.bodyGeneration! };
          expect([slug, (await segmentedHiddenCitationLineTexts(engine, 'default', page, citesHidden)).size > 0]).toEqual([slug, true]);
          expect([slug, (await hiddenCitationLineTexts(truth, citesHidden)).size > 0]).toEqual([slug, true]);
        }
        // The owner reads the cited page: a cut bullet that names its source in the head keeps the owner's real diff.
        const slug = 'notes/cut-hidden-head';
        const ownerEdit = await call(owner, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Intro 1', new_text: 'Intro 2' }], request_id: randomUUID() });
        expect([ownerEdit.isError, ownerEdit.code ?? null]).toEqual([false, null]);
        const ownerDiff = await receiptDiff(owner, String(ownerEdit.body.request_id));
        expect([ownerDiff.includes('-Intro 1\n+Intro 2'), ownerDiff.includes('[hidden]')]).toEqual([true, false]);
      });
    }, 300_000);


    test(`finding 2: an owner credential speaking for the owner alone reads its own private citations (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner', { mayActFor: ['member:fix-owner'] });
        const audience = ['member:fix-owner'];
        const slug = 'notes/owner-audience-parent';
        const line = await citingPage(slug, OWNER_PRIVATE, 'OWNER_AUDIENCE_SUMMARY');
        // The owner's own reads (an audience of the owner alone) open the cited page, so the guard must too.
        const read = await call(owner, 'get_page', { slug: OWNER_PRIVATE }, audience);
        expect(read.isError).toBe(false);
        expect(String(await tailSha(owner, slug, audience))).toMatch(HEX);
        expect(String(await appendDigest(owner, slug, audience))).toMatch(HEX);
        const edited = await call(owner, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} v2` }], request_id: randomUUID() }, audience);
        expect([edited.isError, edited.code ?? null]).toEqual([false, null]);
        // Control: an audience naming another member too reads by intersection and stays hidden from the citation.
        await addMember(engine, 'fix-other');
        const shared = await memberAuth('fix-owner', { mayActFor: ['member:fix-owner', 'member:fix-other'] });
        expect(await appendDigest(shared, slug, ['member:fix-owner', 'member:fix-other'])).toBeNull();
      });
    }, 180_000);

    test(`finding 2: a slug-fenced owner credential reads its own private citations (${kind})`, async () => {
      await fixture(kind, async () => {
        const fenced = await fencedClientAuth('fix-owner', ['notes/']);
        const slug = 'notes/fenced-owner-parent';
        const line = await citingPage(slug, OWNER_PRIVATE, 'FENCED_OWNER_SUMMARY');
        const read = await call(fenced, 'get_page', { slug: OWNER_PRIVATE });
        expect(read.isError).toBe(false);
        expect(String(await tailSha(fenced, slug))).toMatch(HEX);
        expect(String(await appendDigest(fenced, slug))).toMatch(HEX);
        const edited = await call(fenced, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} v2` }], request_id: randomUUID() });
        expect([edited.isError, edited.code ?? null]).toEqual([false, null]);
      });
    }, 180_000);


    test(`finding 4: a granted reader keeps a readable citation of a page in another source (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member', { sources: ['default', OTHER] });
        await engine.putPage('notes/cross-public', { type: 'note', title: 'Cross', compiled_truth: 'Cross-source readable.', timeline: '', frontmatter: {} }, { sourceId: OTHER });
        const read = await call(member, 'get_page', { slug: 'notes/cross-public', source_id: OTHER });
        expect(read.isError).toBe(false);
        const slug = 'notes/cross-parent';
        const line = await citingPage(slug, `[[${OTHER}:notes/cross-public]]`, 'CROSS_READABLE_SUMMARY');
        expect(String(await tailSha(member, slug))).toMatch(HEX);
        expect(String(await appendDigest(member, slug))).toMatch(HEX);
        const edited = await call(member, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: `${line} v2` }], request_id: randomUUID() });
        expect([edited.isError, edited.code ?? null]).toEqual([false, null]);
        // Control: a reader whose grant omits the other source stays hidden from the same citation.
        const narrow = await memberAuth('fix-member');
        expect(await tailSha(narrow, slug)).toBeUndefined();
        expect(await appendDigest(narrow, slug)).toBeNull();
      });
    }, 180_000);

    test(`finding 4: the owner's missing-page exception never answers for a real page in another source its reads refuse (${kind})`, async () => {
      await fixture(kind, async () => {
        const owner = await memberAuth('fix-owner', { sources: ['default', OTHER] });
        await engine.putPage('notes/cross-held', { type: 'note', title: 'Held', compiled_truth: 'Cross-source held.', timeline: '', frontmatter: {} }, { sourceId: OTHER });
        const pageId = (await engine.readPageSnapshot('notes/cross-held', { sourceId: OTHER }))!.page.id;
        await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1::text, $2, 'synthetic test hold')`, [String(pageId), OTHER]);
        const refused = await call(owner, 'get_page', { slug: 'notes/cross-held', source_id: OTHER });
        expect([refused.isError, refused.code]).toEqual([true, 'page_not_found']);
        const slug = 'notes/cross-held-parent';
        const line = await citingPage(slug, `[[${OTHER}:notes/cross-held]]`, 'CROSS_HELD_SUMMARY');
        // Read side (get-page-body.ts tailDigestCites): the digest guard judges the target in its own source.
        expect(await tailSha(owner, slug)).toBeUndefined();
        const cites = tailDigestCites({ engine, remote: true, auth: owner, sourceId: 'default' } as never, { source_id: 'default', slug });
        expect(cites).toBeDefined();
        expect(await cites!.hidden('notes/cross-held', OTHER)).toBe(true);
        // A trusted local caller is never guarded, and a reader whose grant omits the other source reads the citation
        // as hidden, while a granted one reads it.
        expect(tailDigestCites({ engine, remote: false } as never, { source_id: 'default', slug })).toBeUndefined();
        const narrowCites = tailDigestCites({ engine, remote: true, auth: { ...owner, allowedSources: ['default'] }, sourceId: 'default' } as never, { source_id: 'default', slug });
        await engine.putPage('notes/cross-open', { type: 'note', title: 'Open', compiled_truth: 'Cross-source open.', timeline: '', frontmatter: {} }, { sourceId: OTHER });
        expect(await cites!.hidden('notes/cross-open', OTHER)).toBe(false);
        expect(await narrowCites!.hidden('notes/cross-open', OTHER)).toBe(true);
        // Control: the owner's missing-page exception still answers for a slug no page holds in a source its grant
        // reads (through get_page, where the dispatch's caller record names the owner).
        await citingPage('notes/cross-missing-parent', `[[${OTHER}:notes/cross-missing]]`, 'CROSS_MISSING_SUMMARY');
        expect(String(await tailSha(owner, 'notes/cross-missing-parent'))).toMatch(HEX);
        // Write side (the stored writer's predicate): the append digest and the edit view hide the citation.
        expect(await appendDigest(owner, slug)).toBeNull();
        const over = await call(owner, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: line, new_text: '' }], request_id: randomUUID() });
        expect([over.isError, over.code]).toEqual([true, 'edit_no_match']);
        // Receipt side: the owner's own receipt diff, whose context quotes the citation, is blanked.
        const edited = await call(owner, 'edit_page', { slug, expected_revision: await revisionOf(slug), edits: [{ old_text: 'Intro line', new_text: 'Intro line edited' }], request_id: randomUUID() });
        expect(edited.isError).toBe(false);
        const receipt = await call(owner, 'get_write_request', { request_id: String(edited.body.request_id) });
        expect(receipt.isError).toBe(false);
        expect(JSON.stringify(receipt.body)).not.toContain('CROSS_HELD_SUMMARY');
      });
    }, 180_000);

    test(`finding 5: an append refusal whose stored request cannot be read withholds a cited tail's digest (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        // The member's read policy admits the cited page; only a re-derivation hold hides it from the member's reads.
        await engine.putPage('notes/held-cited', { type: 'note', title: 'Held cited', compiled_truth: 'Held content.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        const pageId = (await engine.readPageSnapshot('notes/held-cited', { sourceId: 'default' }))!.page.id;
        await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1::text, 'default', 'synthetic test hold')`, [String(pageId)]);
        const slug = 'notes/held-parent';
        await citingPage(slug, 'notes/held-cited', 'HELD_SUMMARY');
        // Control: with the stored request readable, the stored writer's full predicate withholds the digest.
        expect(await appendDigest(member, slug)).toBeNull();
        let failed = 0;
        const spy = spyOn(engine, 'readWriteRequestsByRequestIds').mockImplementation(async () => {
          failed++;
          throw new Error('synthetic stored-request read failure');
        });
        try {
          expect(await appendDigest(member, slug)).toBeNull();
        } finally {
          spy.mockRestore();
        }
        expect(failed).toBeGreaterThan(0);
      });
    }, 180_000);
  });
}
