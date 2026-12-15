/**
 * A segmented page's body is read and changed only by the brain owner.
 *
 * 1. Protects: a caller who reads as a non-owner (a remote member credential, and a local `--as` member preview) gets one
 *    typed refusal, `segmented_page_owner_only`, from every partial or whole read of a segmented page and from every
 *    edit or append of it. The refusal never scans the stored text, so it carries no byte count and it answers a page
 *    that cites a hidden page, a page that hides a citation in a comment or behind bare carriage returns, and a clean page
 *    in exactly the same words. The remote owner credential, an owner `--as`, and the trusted local CLI are unchanged.
 * 2. Fails when: any read mode (window, lines, bytes, outline, auto, grep, section, around_chunk_id, body none, whole
 *    body, as_of, known_as_of, fetch) or any edit or append of a segmented page answers a non-owner with page text, a
 *    length, a tail digest or a different error from one page to another; or the owner loses a read, edit or append.
 * 3. PGLite always, PostgreSQL when DATABASE_URL is set. The Rust engine refuses these remote operations outright, so
 *    its arm records "refused the same way, no leak" in test/member-preview-citation-gates.test.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential, memberIdentity } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { importSegmented } from './helpers/segmented-privacy-fixture.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const PRIVATE_SLUG = 'notes/r3-private';
const CANARY = 'canary-owner-only-segment';
const CODE = 'segmented_page_owner_only';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
const PROSE = ('Segmented filler prose line. '.repeat(40) + '\n\n').repeat(1400);
const head = (title: string) => `---\ntitle: ${title}\ntype: person\nvalid_from: 2026-01-01\n---\n# ${title}\n\n## Timeline\n\n`;
/** The page bodies: each puts its leak vector in the first lines, then enough prose to be stored as many segments. */
const BODIES: Record<string, string> = {
  // A dated bullet whose summary opens an HTML comment holding a citation of a page the caller cannot read.
  comment: `${head('Comment')}- **2026-01-01** | notes/r3-public — summary <!--\n${CANARY} [Source: ${PRIVATE_SLUG}, 2026-01-01] -->\n\npublic after\n\n## Rest\n\n${PROSE}`,
  // A citation whose date follows two bare carriage returns.
  barecr: `${head('Barecr')}- **2026-12-01** | notes/r3-public — ${CANARY} [Source: ${PRIVATE_SLUG}, \r\r2026-12-01]\n\npublic after\n\n## Rest\n\n${PROSE}`,
  // The ordinary hidden citation and its continuation line.
  citing: `${head('Citing')}public before\n\n- **2026-12-01** | ${PRIVATE_SLUG} — ${CANARY}\n  ${CANARY}-continuation\n\npublic after\n\n## Rest\n\n${PROSE}`,
  // No citation at all.
  clean: `${head('Clean')}public before ${CANARY}\n\npublic after\n\n## Rest\n\n${PROSE}`,
};
const SLUGS = Object.keys(BODIES);
const slugOf = (key: string) => `people/owner-only-${key}`;
const codeOf = (text: string) => { try { return JSON.parse(text).code as string | undefined; } catch { return undefined; } };
const parsed = (text: string) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return { raw: text }; } };

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  let unlisted: Auth; let owner: Auth; let recordedAt: string;

  const bind = async (member: string): Promise<Auth> => {
    const m = await mintLegacyToken(engine, { name: `owner-only-${member}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: m.id }, { member });
    return { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  };
  const remote = async (auth: Auth, name: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
  };
  const ctxFor = (extra: Record<string, unknown> = {}) => ({
    engine, sourceId: 'default', remote: false, dryRun: false,
    config: { engine: engine.kind, embedding_disabled: true } as never,
    logger: { info() {}, warn() {}, error() {} } as never, ...extra,
  }) as unknown as OperationContext;
  /** The local `--as <member>` composition: ctx carries the flag, the caller access carries the identity. */
  const preview = async (member: string, isOwner: boolean, name: string, params: Record<string, unknown>) => {
    const identity = (await memberIdentity(engine, member)).identity;
    const ctx = ctxFor({ accessIdentity: identity, applyRemoteReadPolicy: true });
    try {
      const out = await withCallerAccess({
        identity, applyRemoteReadPolicy: true, hidePrivate: true, owner: isOwner, lineage: false,
        ownerReadsRestricted: false, audienceKindMembers: [], labelledOnly: false, privateReadableSources: [],
      }, () => operationsByName[name]!.handler(ctx, params));
      return { error: false, text: JSON.stringify(out) };
    } catch (e) {
      const err = e as { code?: string; message?: string; detail?: unknown; suggestion?: string };
      return { error: true, text: JSON.stringify({ code: err.code, message: err.message, detail: err.detail, suggestion: err.suggestion }) };
    }
  };
  const trusted = async (name: string, params: Record<string, unknown>) => {
    try { return { error: false, text: JSON.stringify(await operationsByName[name]!.handler(ctxFor(), params)) }; }
    catch (e) { return { error: true, text: JSON.stringify({ code: (e as { code?: string }).code, message: (e as Error).message }) }; }
  };

  type Actor = { label: string; run: (name: string, params: Record<string, unknown>) => Promise<{ error: boolean; text: string }> };
  const actors = (): Actor[] => [
    { label: 'remote non-owner', run: (n, p) => remote(unlisted, n, p) },
    { label: 'member preview', run: (n, p) => preview(UNLISTED, false, n, p) },
  ];
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const refused = (r: { error: boolean; text: string }) => ({ error: r.error, code: codeOf(r.text) });
  /** The refusal with the slug swapped for a fixed token, so two pages' refusals compare equal exactly when the words match. */
  const normalised = (r: { error: boolean; text: string }, slug: string) => r.text.split(slug).join('<slug>');

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    unlisted = await bind(UNLISTED); owner = await bind(OWNER);
    await engine.putPage('notes/r3-public', { type: 'note', title: 'Public source', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage(PRIVATE_SLUG, { type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await enableBeliefLedger(engine, 'default');
    for (const key of SLUGS) {
      const id = await importSegmented(engine, slugOf(key), BODIES[key]!);
      const [{ count }] = await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL', [id]);
      expect(Number(count)).toBeGreaterThan(1);
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.createVersion(slugOf(key), { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const [row] = await engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp())::text AS t`);
    recordedAt = new Date(row!.t).toISOString();
  }, 240_000);
  afterAll(async () => { await close(); });

  const reads: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['window', { lines: { from: 1, count: 15 } }],
    ['markdown window', { lines: { from: 1, count: 15 }, view: 'markdown' }],
    ['bytes', { bytes: { offset: 0, length: 600 } }],
    ['outline', { body: 'outline' }],
    ['auto', { body: 'auto' }],
    ['window mode', { body: 'window' }],
    ['full mode', { body: 'full' }],
    ['cursor', { cursor: 'AAAA' }],
    ['grep with context', { grep: CANARY, context: 2 }],
    ['grep', { grep: CANARY }],
    ['section', { section: 'Timeline' }],
    ['around_chunk_id', { around_chunk_id: 1 }],
    ['body none', { body: 'none' }],
    ['whole body', {}],
    ['whole body with content', { include_content: true }],
    ['as_of', { as_of: '2026-12-09' }],
    ['line anchor', { slug_anchor: true }],
  ];

  for (const actor of ['remote non-owner', 'member preview']) {
    for (const [label, extra] of reads) {
      test(`${actor}: get_page ${label} of a segmented page is refused as owner-only, leaking nothing (${kind})`, async () => {
        const a = actors().find(x => x.label === actor)!;
        const seen: Array<{ key: string; error: boolean; code: string | undefined; leak: boolean; sized: boolean; text: string }> = [];
        for (const key of SLUGS) {
          const slug = slugOf(key);
          const { slug_anchor: anchor, ...rest } = extra as { slug_anchor?: boolean };
          const params = anchor ? { slug: `${slug}#line=1` } : { slug, ...rest };
          const r = await a.run('get_page', params);
          seen.push({ key, error: r.error, code: codeOf(r.text), leak: r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG), sized: /total_bytes|total_lines|tail_sha256|tail_region|\d{4,} ?bytes/.test(r.text), text: normalised(r, slug) });
        }
        expect(seen.map(s => ({ error: s.error, code: s.code, leak: s.leak, sized: s.sized })))
          .toEqual(SLUGS.map(() => ({ error: true, code: CODE, leak: false, sized: false })));
        // A page that hides a citation and a clean page are answered in exactly the same words.
        for (const s of seen) expect(s.text).toBe(seen[0]!.text);
      }, 180_000);
    }
  }

  test(`remote non-owner: get_page fetch of a segmented page is refused as owner-only (${kind})`, async () => {
    for (const key of SLUGS) {
      const r = await remote(unlisted, 'fetch', { id: slugOf(key) });
      expect({ code: codeOf(r.text), leak: r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG) }).toEqual({ code: CODE, leak: false });
    }
  }, 180_000);

  test(`owner credential, owner --as and trusted local keep reading a segmented page (${kind})`, async () => {
    for (const run of [
      (p: Record<string, unknown>) => remote(owner, 'get_page', p),
      (p: Record<string, unknown>) => preview(OWNER, true, 'get_page', p),
      (p: Record<string, unknown>) => trusted('get_page', p),
    ]) {
      const w = await run({ slug: slugOf('clean'), lines: { from: 1, count: 15 } });
      expect(w.error).toBe(false);
      expect(w.text).toContain(CANARY);
      const n = await run({ slug: slugOf('comment'), body: 'none' });
      expect(n.error).toBe(false);
      expect(n.text).toContain('total_bytes');
      const c = await run({ slug: slugOf('comment'), lines: { from: 1, count: 15 } });
      expect(c.text).toContain(PRIVATE_SLUG);
    }
  }, 180_000);

  const edits: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['old_text inside the hidden comment', { edits: [{ old_text: CANARY, new_text: 'overwritten' }] }],
    ['old_text before it', { edits: [{ old_text: 'public after', new_text: 'public after edited' }] }],
    ['old_text the page does not hold', { edits: [{ old_text: 'canary-owner-only-absent', new_text: 'x' }] }],
    ['a heading', { edits: [{ old_text: '## Timeline', new_text: '## Updated' }] }],
    ['a section replace', { section: { heading: 'Timeline', mode: 'replace', content: 'wiped' } }],
  ];
  for (const [label, params] of edits) {
    test(`remote non-owner: edit_page with ${label} of a segmented page is refused as owner-only, with no diff or write (${kind})`, async () => {
      const seen: Array<{ code: string | undefined; leak: boolean; diff: boolean; text: string }> = [];
      for (const key of SLUGS) {
        const slug = slugOf(key);
        const before = await revision(slug);
        const r = await remote(unlisted, 'edit_page', { slug, expected_revision: before, ...params });
        expect(await revision(slug)).toBe(before);
        seen.push({ code: codeOf(r.text), leak: r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG), diff: /"diff"|@@/.test(r.text), text: normalised(r, slug) });
      }
      expect(seen.map(s => ({ code: s.code, leak: s.leak, diff: s.diff }))).toEqual(SLUGS.map(() => ({ code: CODE, leak: false, diff: false })));
      for (const s of seen) expect(s.text).toBe(seen[0]!.text);
    }, 180_000);
  }

  test(`member preview: edit_page of a segmented page is refused as owner-only (${kind})`, async () => {
    for (const key of SLUGS) {
      const slug = slugOf(key);
      const before = await revision(slug);
      const r = await preview(UNLISTED, false, 'edit_page', { slug, expected_revision: before, edits: [{ old_text: CANARY, new_text: 'x' }] });
      expect({ code: codeOf(r.text), leak: r.text.includes(PRIVATE_SLUG) }).toEqual({ code: CODE, leak: false });
      expect(await revision(slug)).toBe(before);
    }
  }, 180_000);

  test(`remote non-owner: append_page to a segmented page is refused alike for a tail with and without a newline (${kind})`, async () => {
    const seen: string[] = [];
    for (const key of SLUGS) {
      const slug = slugOf(key);
      for (const separator of ['auto', 'none']) {
        const before = await revision(slug);
        const r = await remote(unlisted, 'append_page', { slug, text: 'appended line', expected_revision: before, separator, request_id: randomUUID() });
        expect(codeOf(r.text)).toBe(CODE);
        expect(await revision(slug)).toBe(before);
        seen.push(normalised(r, slug));
      }
    }
    for (const s of seen) expect(s).toBe(seen[0]!);
  }, 180_000);

  test(`member preview: append_page to a segmented page is refused as owner-only (${kind})`, async () => {
    const slug = slugOf('clean');
    const before = await revision(slug);
    const r = await preview(UNLISTED, false, 'append_page', { slug, text: 'appended line', expected_revision: before, request_id: randomUUID() });
    expect(codeOf(r.text)).toBe(CODE);
    expect(await revision(slug)).toBe(before);
  }, 180_000);

  test(`the refusal carries no byte count and names only the slug and source (${kind})`, async () => {
    const r = await remote(unlisted, 'get_page', { slug: slugOf('clean'), lines: { from: 1, count: 5 } });
    const body = parsed(r.text);
    expect(String(body.message)).toContain(slugOf('clean'));
    expect(r.text).not.toMatch(/\d{5,}/);
    expect(r.text).not.toMatch(/bytes?\b/i);
  }, 180_000);

  test(`the owner still edits and appends a segmented page, and non-owners' refusals leave the page untouched (${kind})`, async () => {
    const slug = slugOf('citing');
    const edit = await remote(owner, 'edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'public before', new_text: 'public before edited' }] });
    expect(edit.error).toBe(false);
    const append = await remote(owner, 'append_page', { slug, text: 'owner appended line', expected_revision: await revision(slug), request_id: randomUUID() });
    expect(append.error).toBe(false);
    const read = await remote(owner, 'get_page', { slug, lines: { from: 1, count: 15 } });
    expect(read.text).toContain('public before edited');
    expect(read.text).toContain(CANARY);
    const local = await trusted('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'public before edited', new_text: 'public before' }] });
    expect(local.error).toBe(false);
  }, 180_000);

  for (const actor of ['remote non-owner', 'member preview']) {
    test(`${actor}: get_page known_as_of of a segmented page is refused as owner-only (${kind})`, async () => {
      const a = actors().find(x => x.label === actor)!;
      const seen = [];
      for (const key of SLUGS) {
        const r = await a.run('get_page', { slug: slugOf(key), known_as_of: recordedAt });
        seen.push({ code: codeOf(r.text), leak: r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG), sized: /total_bytes/.test(r.text), text: normalised(r, slugOf(key)) });
      }
      expect(seen.map(s => ({ code: s.code, leak: s.leak, sized: s.sized }))).toEqual(SLUGS.map(() => ({ code: CODE, leak: false, sized: false })));
      for (const s of seen) expect(s.text).toBe(seen[0]!.text);
    }, 180_000);

    test(`${actor}: get_versions of a segmented page withholds every size and body reference (${kind})`, async () => {
      const a = actors().find(x => x.label === actor)!;
      for (const key of SLUGS) {
        for (const extra of [{}, { include_body: true }, { known_as_of: recordedAt }]) {
          const r = await a.run('get_versions', { slug: slugOf(key), ...extra });
          expect(r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG)).toBe(false);
          expect(r.text).not.toMatch(/total_bytes|body_bytes|body_ref|"cites"/);
        }
      }
    }, 180_000);

    test(`${actor}: get_chunks of a segmented page is refused as owner-only (${kind})`, async () => {
      const a = actors().find(x => x.label === actor)!;
      const seen = [];
      for (const key of SLUGS) {
        const r = await a.run('get_chunks', { slug: slugOf(key) });
        seen.push({ code: codeOf(r.text), leak: r.text.includes(CANARY) || r.text.includes(PRIVATE_SLUG), text: normalised(r, slugOf(key)) });
      }
      expect(seen.map(s => ({ code: s.code, leak: s.leak }))).toEqual(SLUGS.map(() => ({ code: CODE, leak: false })));
      for (const s of seen) expect(s.text).toBe(seen[0]!.text);
    }, 180_000);

    for (const [name, params] of [
      ['search', { query: CANARY }], ['query', { query: CANARY }], ['recall', { query: CANARY }], ['search_exact', { phrase: CANARY }],
    ] as const) {
      test(`${actor}: ${name} returns no row of a segmented page (${kind})`, async () => {
        const a = actors().find(x => x.label === actor)!;
        const r = await a.run(name, params);
        // search_exact echoes the phrase it was asked for; that echo is the caller's own input, not page text.
        const shown = r.text.replace(`"phrase":"${CANARY}"`, '');
        expect(shown.includes(CANARY) || shown.includes(PRIVATE_SLUG)).toBe(false);
        for (const key of SLUGS) expect(shown.includes(slugOf(key))).toBe(false);
      }, 180_000);
    }
  }

  test(`owner credential finds a segmented page through search and keeps its chunks and versions (${kind})`, async () => {
    const found = await remote(owner, 'search', { query: CANARY });
    expect(found.error).toBe(false);
    expect(SLUGS.some(key => found.text.includes(slugOf(key)))).toBe(true);
    const chunks = await remote(owner, 'get_chunks', { slug: slugOf('clean') });
    expect(chunks.error).toBe(false);
    expect(chunks.text).toContain('chunk_text');
    const exact = await remote(owner, 'search_exact', { phrase: CANARY });
    expect(exact.error).toBe(false);
    expect(SLUGS.some(key => exact.text.includes(slugOf(key)))).toBe(true);
    const versions = await remote(owner, 'get_versions', { slug: slugOf('clean') });
    expect(versions.error).toBe(false);
    expect((await trusted('get_versions', { slug: slugOf('clean') })).error).toBe(false);
  }, 180_000);
}
