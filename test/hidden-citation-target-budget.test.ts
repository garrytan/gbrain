/**
 * The citation scan's target budget (PR 11321: Capy 01M9HSNQR6YM4JG8BW2A7F6JFQ, carbon round 16). Both engines: one
 * shared PGLite engine reset per test, and a per-test isolated PostgreSQL database. Fail-first on 391abf2f46.
 *
 *  - Capy: the bound charges each distinct cited page once, before any lookup, so 513 links to one page cost one
 *    target (one alias lookup) and 200 citation sources of 3 links to one page each cost 200, inline and segmented.
 *    An `#anchor` names no other page (verify-1): 513 distinct anchors on one page cost one target too.
 *  - MUST 1: a self-link is charged too (the real pass looks it up before the extractor drops it), so 512 distinct
 *    targets plus one self-link are refused with no database read; 2048 self-links, anchored or not, are one target:
 *    they cost the reads two of them cost, and a few self-links beside a real citation behave as before.
 *  - capy-r17 (1): a self-link cites the page itself, judged by that page's readability alone: anchored or not, one or
 *    many, wikilink or markdown, inline and segmented classify alike (none on a readable page, hidden on a hidden one).
 *  - MUST 2: the tail digest (get_page body:'none', append_page's tail_changed) and the receipt diff
 *    (get_write_request, list_write_requests) scan citations under the same budget: 2048 links to one page give the
 *    same output with one alias lookup per scan (append_page scans twice: its write's tail check and its refusal's
 *    digest); 2048 distinct targets fail closed (no digest, a blanked diff) with at most 512 alias lookups per scan.
 *  - NOTE 1: the publication recheck of a segmented page that took the whole-body fallback refuses past the bound.
 *  - carbon r17 MUST 1 (a): 511 missing pages plus one hidden-or-missing [[members/...]] (and its page-relative markdown
 *    twin from memory/) sit at the 512 bound; whether the hidden page exists must not decide the edit's outcome.
 *  - carbon r17 MUST 1 (b): mixed-case spellings of one page are distinct spellings, each charged before any lookup:
 *    512 are accepted and 513, 2048 and 2049 refuse, alike whether the page exists hidden or is missing.
 *  - carbon r17 MUST 1 (d), verify-1: identical links and #anchor variants of one page still charge one spelling, so
 *    511 distinct pages plus 1026 links to one more page sit exactly at the bound and one more distinct page refuses.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { WriteAuthority, WriteRequest } from '../src/core/persistence/model.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { assertEditCitationsStillReadable, assertSegmentedCitationsReadable, hiddenCitationSources } from '../src/core/persistence/page-edit.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { citationTargetKeys } from '../src/core/persistence/citation-budget.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const CITED = 'notes/hidden-citation';
let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;
let auth: Record<string, unknown>;
let authority: WriteAuthority;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  if (pgliteEngine) { await disposePersistenceConsumer(pgliteEngine); await pgliteEngine.disconnect(); }
});

async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('pages.segmented_storage', 'on');
  for (const id of ['budget-owner', 'budget-member']) await addMember(engine, id);
  await setOwner(engine, 'budget-owner');
  __resetPrivateVisibilityCacheForTests();
  const token = await mintLegacyToken(engine, { name: 'target-budget', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: token.id }, { member: 'budget-member' });
  auth = { token: token.token, principal: { kind: 'legacy_token', id: token.id }, member: { id: 'budget-member', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
  authority = { version: 1, principal: { kind: 'legacy_token', id: token.id }, remote: true, excludePrivate: true,
    sourceId: 'default', sourceIncarnation: source!.incarnation, scopes: ['read', 'write'], operations: null, slugPrefixes: null, autoLinkTrusted: false };
  await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['budget-owner'] } }, { sourceId: 'default' });
}

async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
  if (kind === 'postgres') {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    try { await setup(); await run(); } finally { await disposePersistenceConsumer(engine); await isolated.close(); }
  } else {
    engine = pgliteEngine;
    await resetPgliteState(pgliteEngine);
    await setup();
    try { await run(); } finally { await disposePersistenceConsumer(engine); }
  }
}

/** Public cited pages c/0 .. c/(n-1). */
async function publicPages(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await engine.putPage(`c/${i}`, { type: 'note', title: `c ${i}`, compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
}

/** The engine with alias and raw-SQL reads counted. */
function counted(): { target: BrainEngine; aliases: () => number; raw: () => number } {
  let aliases = 0, raw = 0;
  const target = new Proxy(engine, { get(db, key) {
    if (key === 'resolveSlugWithAlias') return async (...args: unknown[]) => { aliases++; return (db.resolveSlugWithAlias as (...a: unknown[]) => Promise<string>).apply(db, args); };
    if (key === 'executeRaw') return async (...args: unknown[]) => { raw++; return (db.executeRaw as (...a: unknown[]) => Promise<unknown>).apply(db, args); };
    const value = Reflect.get(db, key, db); return typeof value === 'function' ? value.bind(db) : value;
  } });
  return { target, aliases: () => aliases, raw: () => raw };
}

async function call(name: string, params: Record<string, unknown>, target: BrainEngine = engine) {
  const out = await dispatchToolCall(target, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { isError: out.isError === true, body: JSON.parse(String(out.content[0]!.text)) as Record<string, unknown> };
}

let pages = 0;
/** The remote member's inline or segmented citation scan of `body` on a page at `slug` (created with `frontmatter`): the
 * refusal code, 'hidden' (an inline scan that found a hidden citation, a segmented scan's edit_protected_span), or 'none'. */
async function scan(path: 'inline' | 'segmented', slug: string, body: string, target: BrainEngine, writer: WriteAuthority = authority,
  frontmatter: Record<string, unknown> = {}): Promise<string> {
  try {
    // Both paths judge a page that exists (capy-r17 (1)): a self-link cites it, so its own readability decides.
    if (path === 'inline') {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Self.', timeline: '', frontmatter }, { sourceId: 'default' });
      return (await hiddenCitationSources(target, writer, body, slug))?.size ? 'hidden' : 'none';
    } else {
      await createSegmentedPage(engine, { slug, truth: body, meta: { frontmatter } });
      const { splicePage } = await import('../src/core/page-body/splice.ts');
      const page = await splicePage(engine, (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.id!);
      await assertSegmentedCitationsReadable(target, writer, page!, slug);
    }
    return 'none';
  } catch (error) {
    const code = (error as { code?: string }).code ?? String(error);
    return code === 'edit_protected_span' ? 'hidden' : code;
  }
}

const line = (links: string[], tail = 'summary') => `- **2025-06-18** | ${links.join(' ')} — ${tail}`;

/** The remote member's edit of the line above `citation` on a new page at `slug`: whether it failed, and its code. */
async function editOutcome(slug: string, citation: string): Promise<{ editFailed: boolean; code: unknown }> {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Intro 0\n${citation}\n`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
  const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const edit = await call('edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro 0', new_text: 'Intro 1' }], request_id: crypto.randomUUID() });
  return { editFailed: edit.isError, code: edit.isError ? edit.body.code ?? null : null };
}

/** The hidden page `memory/<who>` (the second arm of a [[members/...]] lookup), or no page at all. */
async function memberPage(who: string, exists: boolean): Promise<void> {
  if (exists) await engine.putPage(`memory/${who}`, { type: 'note', title: 'Member', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['budget-owner'] } }, { sourceId: 'default' });
}

/** The first `n` distinct letter-case spellings of `slug` (the all-lowercase one first). */
function spellings(slug: string, n: number): string[] {
  const letters = [...slug].flatMap((c, i) => (/[a-z]/.test(c) ? [i] : []));
  return Array.from({ length: n }, (_, m) => [...slug].map((c, i) => (letters.indexOf(i) >= 0 && (m >> letters.indexOf(i)) & 1 ? c.toUpperCase() : c)).join(''));
}

const fillers = Array.from({ length: 511 }, (_, i) => `[[m/${i}]]`);

test('verify-1: an #anchor is not a target of its own; two anchors on one page charge one target', async () => {
  const keys = async (text: string) => [...(await citationTargetKeys('default', 'notes/self', text, () => true)).pages];
  const spelled = async (text: string) => [...(await citationTargetKeys('default', 'notes/self', text, () => true)).spellings];
  expect({
    wikilinks: await keys('[[p#a]] [[p#b]]'),
    markdown: await keys('[x](base.md#s1) [y](base.md#s2) [z](base.md)'),
    self: await keys('[[notes/self#s0]] [[notes/self#s1]] [[notes/self]]'),
    distinct: await keys('[[p#a]] [[q#a]]'),
    cased: await keys('[[m/p]] [[M/p]] [[m/P]]'),
  }).toEqual({
    wikilinks: ['default\0p'],
    markdown: ['default\0notes/base'],
    self: ['default\0notes/self'],
    distinct: ['default\0p', 'default\0q'],
    cased: ['default\0m/p'],
  });
  // carbon r17 MUST 1: the charged keys are spellings; an anchor still adds none, a letter-case spelling adds one.
  expect({
    anchored: await spelled('[[m/p#a]] [[m/p#b]] [[m/p]]'),
    markdown: await spelled('[x](base.md#s1) [y](Base.md#s2) [z](BASE.MD)'),
    cased: await spelled('[[m/p]] [[M/p]] [[m/P]] [[m/p#a]]'),
  }).toEqual({
    anchored: ['default\0m/p'],
    markdown: ['default\0notes/base'],
    cased: ['default\0m/p', 'default\0M/p', 'default\0m/P'],
  });
});

for (const kind of testBackends()) {
  test(`Capy: the bound charges each distinct link target once, inline and segmented (${kind})`, async () => {
    await fixture(kind, async () => {
      await publicPages(200);
      const cases: Array<[string, string, number]> = [
        // [name, body, alias lookups]
        ['513 links to one page on one line', line(Array.from({ length: 513 }, () => '[[c/0]]')), 1],
        ['513 distinct anchors on one page on one line', line(Array.from({ length: 513 }, (_, i) => `[[c/0#a${i}]]`)), 1],
        ['200 sources of 3 links to one page each', Array.from({ length: 200 }, (_, i) => line([`[[c/${i}]]`, `[[c/${i}]]`, `[[c/${i}]]`], `summary ${i}`)).join('\n'), 200],
      ];
      const got: unknown[] = [], want: unknown[] = [];
      for (const [name, citations, lookups] of cases) for (const path of ['inline', 'segmented'] as const) {
        const { target, aliases } = counted();
        const refusal = await scan(path, `notes/capy-${pages++}`, `Budget intro\n${citations}\n`, target);
        console.log('TARGET_BUDGET_CAPY', JSON.stringify({ name, path, aliases: aliases(), refusal }));
        got.push({ name, path, refusal, aliases: aliases() });
        want.push({ name, path, refusal: 'none', aliases: lookups });
      }
      expect(got).toEqual(want);
    });
  }, 300_000);

  test(`MUST 1: self-links are charged before any lookup, inline and segmented (${kind})`, async () => {
    await fixture(kind, async () => {
      const got: unknown[] = [], want: unknown[] = [];
      for (const path of ['inline', 'segmented'] as const) {
        const distinct = Array.from({ length: 512 }, (_, i) => `[[c/${i}]]`);
        const cases: Array<[string, (slug: string, base: string) => string, string, number | string | null]> = [
          // [name, citation lines for the page at slug, refusal, database reads (null: not pinned; a name: the same
          // reads as that case, so an anchor costs no lookup of its own)]
          ['512 distinct targets plus one self-wikilink', slug => line([...distinct, `[[${slug}#a]]`]), 'edit_citation_limit', 0],
          ['512 distinct targets plus one same-directory self markdown link', (_slug, base) => line([...distinct, `[x](${base}.md)`]), 'edit_citation_limit', 0],
          // A self-link cites the page itself (capy-r17 (1)): on a page the writer reads, none hides, anchored or not.
          ['2048 identical self-wikilinks', slug => line(Array.from({ length: 2048 }, () => `[[${slug}]]`)), 'none', null],
          ['2048 identical self markdown links', (_slug, base) => line(Array.from({ length: 2048 }, () => `[x](${base}.md)`)), 'none', null],
          ['two self-wikilinks with distinct anchors', slug => line([`[[${slug}#s0]]`, `[[${slug}#s1]]`]), 'none', null],
          ['2048 self-wikilinks with distinct anchors', slug => line(Array.from({ length: 2048 }, (_, i) => `[[${slug}#s${i}]]`)), 'none', 'two self-wikilinks with distinct anchors'],
          ['two same-directory self markdown links with distinct anchors', (_slug, base) => line([`[x](${base}.md#s0)`, `[x](${base}.md#s1)`]), 'none', null],
          ['2048 same-directory self markdown links with distinct anchors', (_slug, base) => line(Array.from({ length: 2048 }, (_, i) => `[x](${base}.md#s${i})`)), 'none', 'two same-directory self markdown links with distinct anchors'],
          ['two self-links beside a hidden citation', (slug, base) => line([`[[${slug}#a]]`, `[x](${base}.md)`, `[[${CITED}]]`]), 'hidden', null],
        ];
        const measured = new Map<string, number>();
        for (const [name, citations, refused, reads] of cases) {
          const base = `self-${pages++}`, slug = `notes/${base}`;
          const { target, aliases, raw } = counted();
          const refusal = await scan(path, slug, `Budget intro\n${citations(slug, base)}\n`, target);
          console.log('TARGET_BUDGET_SELF', JSON.stringify({ name, path, aliases: aliases(), raw: raw(), refusal }));
          measured.set(name, aliases() + raw());
          got.push({ name, path, refusal, reads: reads === null ? null : aliases() + raw(), boundedReads: aliases() + raw() <= 64 });
          want.push({ name, path, refusal: refused, reads: typeof reads === 'string' ? measured.get(reads) : reads, boundedReads: true });
        }
      }
      expect(got).toEqual(want);
    });
  }, 300_000);

  test(`capy-r17 (1), Capy 01M9J0RX82574JJWDCZRCVPJWN: a self-link classifies by its page alone, anchored or not, inline and segmented (${kind})`, async () => {
    await fixture(kind, async () => {
      const rows: Array<[string, (slug: string, base: string) => string]> = [
        ['[[slug]]', slug => `[[${slug}]]`],
        ['[[slug#a]]', slug => `[[${slug}#a]]`],
        ['[x](base.md)', (_slug, base) => `[x](${base}.md)`],
        ['[x](base.md#a)', (_slug, base) => `[x](${base}.md#a)`],
        ['two identical self-wikilinks', slug => `[[${slug}]] [[${slug}]]`],
        ['two self-wikilinks with distinct anchors', slug => `[[${slug}#s0]] [[${slug}#s1]]`],
        ['two identical self markdown links', (_slug, base) => `[x](${base}.md) [x](${base}.md)`],
        ['two self markdown links with distinct anchors', (_slug, base) => `[x](${base}.md#s0) [x](${base}.md#s1)`],
      ];
      const got: unknown[] = [], want: unknown[] = [];
      // The anchor changes only the charge key: the page itself decides, readable (none) or not (hidden), on both paths.
      for (const readable of [true, false]) for (const [name, links] of rows) for (const path of ['inline', 'segmented'] as const) {
        const base = `anchored-${pages++}`, slug = `notes/${base}`;
        const refusal = await scan(path, slug, `Budget intro\n${line([links(slug, base)])}\n`, engine, authority, readable ? {} : { readable_by: ['budget-owner'] });
        got.push({ readable, name, path, refusal });
        want.push({ readable, name, path, refusal: readable ? 'none' : 'hidden' });
      }
      expect(got).toEqual(want);
    });
  }, 300_000);

  test(`carbon r17 MUST 1 (a): at the 512 bound, a hidden page and a missing one give the same edit outcome (${kind})`, async () => {
    await fixture(kind, async () => {
      const got: unknown[] = [], want: unknown[] = [];
      for (const exists of [true, false]) {
        const who = exists ? 'members/alice-example' : 'members/missing-example';
        await memberPage(who, exists);
        const variants: Array<[string, string, string]> = [
          // [variant, page slug, citation line]: one wikilink; a wikilink and the markdown link that resolves page-relative.
          ['wikilink on notes/', `notes/probe-${pages++}`, line([...fillers, `[[${who}]]`])],
          ['wikilink and markdown on memory/', `memory/probe-${pages++}`, line([...fillers, `[[${who}]]`, `[x](${who}.md)`])],
        ];
        for (const [variant, slug, citation] of variants) {
          const outcome = await editOutcome(slug, citation);
          console.log('TARGET_BUDGET_R17_A', JSON.stringify({ variant, exists, outcome }));
          got.push({ variant, exists, ...outcome });
          want.push({ variant, exists, editFailed: false, code: null });
        }
      }
      expect(got).toEqual(want);
    });
  }, 300_000);

  test(`carbon r17 MUST 1 (b): each letter-case spelling of one page is charged, alike for a hidden page and a missing one (${kind})`, async () => {
    await fixture(kind, async () => {
      const got: unknown[] = [], want: unknown[] = [];
      for (const exists of [true, false]) {
        const who = exists ? 'members/alice-example' : 'members/missing-example';
        await memberPage(who, exists);
        // At and over the 512 charge cap, and at and over MAX_CITATION_KIND_LOOKUPS (2048).
        for (const count of [512, 513, 2048, 2049]) {
          const outcome = await editOutcome(`notes/spell-${pages++}`, line(spellings(who, count).map(s => `[[${s}]]`)));
          console.log('TARGET_BUDGET_R17_B', JSON.stringify({ count, exists, outcome }));
          got.push({ count, exists, ...outcome });
          want.push({ count, exists, ...(count <= 512 ? { editFailed: false, code: null } : { editFailed: true, code: 'edit_citation_limit' }) });
        }
      }
      expect(got).toEqual(want);
    });
  }, 300_000);

  test(`carbon r17 MUST 1 (d), verify-1: identical links and #anchor variants of one page still charge one spelling (${kind})`, async () => {
    await fixture(kind, async () => {
      await publicPages(1);
      const repeats = [...Array.from({ length: 513 }, () => '[[c/0]]'), ...Array.from({ length: 513 }, (_, i) => `[[c/0#a${i}]]`)];
      const got: unknown[] = [];
      for (const [name, links] of [['511 distinct pages and 1026 links to one more', fillers],
        ['512 distinct pages and 1026 links to one more', [...fillers, '[[m/511]]']]] as const) {
        // The charged set is request-wide: the distinct pages on one citation line, the repeats on the next.
        got.push({ name, ...await editOutcome(`notes/repeat-${pages++}`, `${line([...links])}\n${line(repeats, 'repeats')}`) });
      }
      expect(got).toEqual([
        { name: '511 distinct pages and 1026 links to one more', editFailed: false, code: null },
        { name: '512 distinct pages and 1026 links to one more', editFailed: true, code: 'edit_citation_limit' },
      ]);
    });
  }, 300_000);

  test(`MUST 2: the tail digest and the receipt diff scan citations under the same budget (${kind})`, async () => {
    await fixture(kind, async () => {
      await publicPages(2048);
      const repeated = line(Array.from({ length: 2048 }, () => '[[c/0]]'));
      const distinct = line(Array.from({ length: 2048 }, (_, i) => `[[c/${i}]]`));
      const results: unknown[] = [], expected: unknown[] = [];
      for (const [shape, citation] of [['2048 links to one page', repeated], ['2048 distinct targets', distinct]] as const) {
        const failClosed = shape === '2048 distinct targets';
        // One alias lookup per scan; append_page scans twice (the write's own tail check, then the refusal's digest).
        const within = (n: number, scans = 1) => failClosed ? n <= 512 * scans : n === scans;
        // Tail digest: the citation line ends the page.
        const tailSlug = `notes/tail-${failClosed ? 'distinct' : 'repeated'}`;
        await engine.putPage(tailSlug, { type: 'note', title: 'Tail', compiled_truth: `Intro.\n${citation}`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
        const get = counted();
        const page = await call('get_page', { slug: tailSlug, body: 'none' }, get.target);
        const digest = (page.body.size as Record<string, unknown> | undefined)?.tail_sha256;
        results.push({ shape, op: 'get_page', digest: typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest), lookups: within(get.aliases()) });
        expected.push({ shape, op: 'get_page', digest: !failClosed, lookups: true });
        const append = counted();
        const refused = await call('append_page', { slug: tailSlug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() }, append.target);
        const current = refused.body.code === 'tail_changed' ? JSON.parse(String(refused.body.detail)).current_tail_sha256 : 'not tail_changed';
        results.push({ shape, op: 'append_page', digest: typeof current === 'string' && /^[0-9a-f]{64}$/.test(current), refused: current === null || typeof current === 'string', lookups: within(append.aliases(), 2) });
        expected.push({ shape, op: 'append_page', digest: !failClosed, refused: true, lookups: true });
        // Receipt diff: the member's edit, then the citation line added to the page under it.
        const receiptSlug = `notes/receipt-${failClosed ? 'distinct' : 'repeated'}`;
        await engine.putPage(receiptSlug, { type: 'note', title: 'Receipt', compiled_truth: 'Intro line\nTail line.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        const revision = (await engine.readPageSnapshot(receiptSlug, { sourceId: 'default' }))!.revision;
        const edit = await call('edit_page', { slug: receiptSlug, expected_revision: revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }], request_id: crypto.randomUUID() });
        expect(edit.isError).toBe(false);
        const requestId = String(edit.body.request_id);
        const before = String(((await call('get_write_request', { request_id: requestId })).body.outcome as Record<string, unknown>).diff);
        const edited = (await engine.readPageSnapshot(receiptSlug, { sourceId: 'default' }))!;
        await engine.putPage(receiptSlug, { type: 'note', title: 'Receipt', compiled_truth: `Intro edited\n${citation}\nTail line.`, timeline: '', frontmatter: {} }, { sourceId: 'default', expectedRevision: edited.revision });
        const one = counted();
        const after = String(((await call('get_write_request', { request_id: requestId }, one.target)).body.outcome as Record<string, unknown>).diff);
        const list = counted();
        const receipts = (await call('list_write_requests', {}, list.target)).body.requests as Array<Record<string, unknown>>;
        const listedDiff = String((receipts.find(r => r.request_id === requestId)?.outcome as Record<string, unknown> | undefined)?.diff);
        const blanked = before.split('\n').map(l => (/^[-+ ]/.test(l) ? `${l.slice(0, 1)}[hidden]` : l)).join('\n');
        console.log('TARGET_BUDGET_RECEIPT', JSON.stringify({ shape, one: one.aliases(), list: list.aliases(), before, after, listedDiff }));
        results.push({ shape, op: 'get_write_request', diff: after, lookups: within(one.aliases()) });
        expected.push({ shape, op: 'get_write_request', diff: failClosed ? blanked : before, lookups: true });
        results.push({ shape, op: 'list_write_requests', diff: listedDiff, lookups: within(list.aliases()) });
        expected.push({ shape, op: 'list_write_requests', diff: failClosed ? blanked : before, lookups: true });
      }
      expect(results).toEqual(expected);
    });
  }, 600_000);

  test(`NOTE 1: the publication recheck of a segmented page that took the whole-body fallback refuses past the bound (${kind})`, async () => {
    await fixture(kind, async () => {
      await publicPages(600);
      const results: unknown[] = [];
      for (const count of [512, 600]) {
        const slug = `notes/fallback-recheck-${count}`;
        await createSegmentedPage(engine, { slug, truth: `Budget intro\n${line(Array.from({ length: count }, (_, i) => `[[c/${i}]]`))}\n` });
        const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        const row = { id: crypto.randomUUID(), operation: 'edit_page', source_id: 'default', source_incarnation: authority.sourceIncarnation,
          slug, page_id: snapshot.page.id, worktree_id: null, principal_kind: authority.principal.kind, principal_id: authority.principal.id,
          authority, intent: { expected_revision: snapshot.revision, edits: [{ old_text: 'Budget intro', new_text: 'Budget edited' }] } } as unknown as WriteRequest;
        const { target, aliases } = counted();
        let refusal = 'none';
        try { await assertEditCitationsStillReadable(target, row, undefined); } catch (error) { refusal = (error as { code?: string }).code ?? String(error); }
        console.log('TARGET_BUDGET_FALLBACK_RECHECK', JSON.stringify({ count, aliases: aliases(), refusal }));
        results.push({ count, refusal, lookupsWithinBound: aliases() <= 512 });
      }
      expect(results).toEqual([{ count: 512, refusal: 'none', lookupsWithinBound: true }, { count: 600, refusal: 'edit_citation_limit', lookupsWithinBound: true }]);
    });
  }, 300_000);
}
