/**
 * Citation hiding beyond the plain `readable_by` set, pinned end to end.
 * Both engines: one shared PGLite engine created in beforeAll and reset per
 * test, and a per-test isolated PostgreSQL database
 * (test/helpers/persistence-postgres.ts). No source changes.
 *
 *  - Markdown-linked citations (root `/notes/...` and `./relative`) are hidden
 *    from a caller who cannot read the cited page exactly like bare-wire
 *    citations: the visible-edit receipt never quotes the canary summary or
 *    detail, and a reader of the cited page still edits the same citation.
 *  - Trust floors and rederive holds: a citation hidden by a token min-trust
 *    floor, by a page held for rederive, or by the global read filter stays
 *    absent from the visible-edit receipt while its direct read is refused.
 *  - Separator-merge refusal: editing the separator before a leading hidden
 *    truth or timeline citation cannot declassify it — a refusal is safe, and
 *    a successful edit must retain the citation's line boundary so the next
 *    edit's view still masks the canary.
 *  - A missing-section refusal never lists a hidden indented heading, and the
 *    first visible character after an opening hidden citation stays editable.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setTokenMinTrust } from '../src/core/trust/min-trust.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { applyPageEdits, citationBlocks, hiddenCitationSources } from '../src/core/persistence/page-edit.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const CITED = 'notes/cited-example';
const SUMMARY = 'citationcanarysummary';
const DETAIL = 'citationcanarydetail';
const hidden = (source = CITED) => `- **2025-06-18** | ${source} — ${SUMMARY}\n  ${DETAIL}`;
type Auth = Record<string, unknown>;
let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;
let unlisted: Auth, reader: Auth, floored: Auth;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => { await pgliteEngine?.disconnect(); });

/** Per-test data: config, members, tokens and the cited page, on the test's own engine. */
async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  for (const member of ['owner-example', 'reader-example', 'unlisted-example']) await addMember(engine, member);
  await setOwner(engine, 'owner-example');
  __resetPrivateVisibilityCacheForTests();
  async function auth(member: string, floor = false): Promise<Auth> {
    const minted = await mintLegacyToken(engine, { name: `links-floors-${member}-${floor}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    if (floor) await setTokenMinTrust(engine, minted.id, 'user_confirmed');
    return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], ...(floor ? { minTrust: 'user_confirmed' } : {}) };
  }
  unlisted = await auth('unlisted-example');
  reader = await auth('reader-example');
  floored = await auth('reader-example', true);
  await engine.putPage(CITED, { type: 'note', title: 'Cited', compiled_truth: 'Restricted source.', timeline: '', frontmatter: { readable_by: ['owner-example', 'reader-example'] } }, { sourceId: 'default' });
}

/**
 * Per-test fixture: fresh per-test data (resetPgliteState on the shared PGLite
 * engine; each PostgreSQL test gets its own isolated database from
 * `isolatedPersistencePostgres`), then the members/owner/pages setup.
 */
async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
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

async function call(auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, { ...params, _meta: { hot_memory: 'off' } }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* non-JSON result */ }
  return { isError: out.isError === true, text, body };
}

async function put(slug: string, truth: string, timeline = '') {
  await engine.putPage(slug, { type: 'note', title: 'Parent', compiled_truth: truth, timeline, frontmatter: {} }, { sourceId: 'default' });
  await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw('UPDATE pages SET trust_tier = $1 WHERE source_id = $2 AND slug = $3', ['user_confirmed', 'default', slug])));
  return (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
}

for (const kind of testBackends()) {
  for (const [label, source] of [['root', '[Cited](/notes/cited-example.md)'], ['relative', '[Cited](./cited-example.md)']] as const) {
    test(`markdown ${label} citation stays absent from visible-edit receipt (${kind})`, async () => {
      await fixture(kind, async () => {
        expect((await call(unlisted, 'get_page', { slug: CITED })).isError).toBe(true);
        const slug = `notes/md-${label}-parent`;
        const revision = await put(slug, `Public before\n${hidden(source)}\nPublic end`);
        const out = await call(unlisted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Public before', new_text: 'Public after' }] });
        expect(out.isError).toBe(false);
        expect(out.text).not.toContain(SUMMARY);
        expect(out.text).not.toContain(DETAIL);
      });
    }, 180_000);
  }

  test(`control: readable markdown citation is still editable (${kind})`, async () => {
    await fixture(kind, async () => {
      expect((await call(reader, 'get_page', { slug: CITED })).isError).toBe(false);
      const slug = 'notes/md-reader-parent';
      const revision = await put(slug, `Public before\n${hidden('[Cited](./cited-example.md)')}\nPublic end`);
      const out = await call(reader, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: SUMMARY, new_text: 'readersummary' }] });
      expect(out.isError).toBe(false);
      expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain('readersummary');
    });
  }, 180_000);

  for (const restriction of ['token-floor', 'held-rederive', 'global-filter'] as const) {
    test(`${restriction} citation stays absent from visible-edit receipt (${kind})`, async () => {
      await fixture(kind, async () => {
        const cited = `notes/source-${restriction}`, slug = `notes/parent-${restriction}`;
        await put(cited, 'Source content.');
        if (restriction !== 'held-rederive') await engine.executeRaw('UPDATE pages SET trust_tier = $1 WHERE source_id = $2 AND slug = $3', ['external_untrusted', 'default', cited]);
        else {
          const page = (await engine.getPage(cited, { sourceId: 'default' }))!;
          await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'synthetic-hold')", [String(page.id)]);
        }
        const auth = restriction === 'token-floor' ? floored : reader;
        if (restriction === 'global-filter') await engine.setConfig('trust.read_policy', 'filter');
        try {
          const denied = await call(auth, 'get_page', { slug: cited });
          expect([denied.isError, denied.body.code]).toEqual([true, 'page_not_found']);
          const revision = await put(slug, `Public before\n${hidden(cited)}\nPublic end`);
          const out = await call(auth, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Public before', new_text: 'Public after' }] });
          expect(out.isError).toBe(false);
          expect(out.text).not.toContain(SUMMARY);
          expect(out.text).not.toContain(DETAIL);
        } finally { if (restriction === 'global-filter') await engine.setConfig('trust.read_policy', 'label'); }
      });
    }, 180_000);
  }

  for (const region of ['timeline', 'truth'] as const) {
    test(`editing the separator before a leading hidden ${region} citation cannot declassify it (${kind})`, async () => {
      await fixture(kind, async () => {
        const slug = `notes/leading-${region}-parent`;
        const revision = await put(slug, region === 'truth' ? `${hidden()}\nVisible line` : 'Public truth.', region === 'timeline' ? `${hidden()}\nVisible line` : '');
        const authority = { remote: true, sourceId: 'default', allowedSources: ['default'], scopes: ['read', 'write'], principal: unlisted.principal, member: unlisted.member } as unknown as WriteAuthority;
        const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
        const hiddenBefore = await hiddenCitationSources(engine, authority, `${page.compiled_truth}\n${page.timeline}`);
        expect(hiddenBefore?.has(CITED)).toBe(true);
        const before = applyPageEdits(page, [], true, [{ old_text: 'Visible line', new_text: 'Visible line' }], undefined, undefined, undefined, hiddenBefore);
        expect(before.before).not.toContain(SUMMARY);
        const edit = region === 'timeline'
          ? { old_text: '\n\n<!-- timeline -->\n\n', new_text: '\n\n<!-- timeline -->\nprefix' }
          : { old_text: 'title: Parent\n---\n\n', new_text: 'title: Parent\n---\nprefix' };
        const out = await call(unlisted, 'edit_page', { slug, expected_revision: revision, edits: [edit] });
        // A refusal is safe; a successful edit must retain the citation's line boundary.
        if (out.isError) return;
        const stored = (await engine.getPage(slug, { sourceId: 'default' }))!;
        const hiddenAfter = await hiddenCitationSources(engine, authority, `${stored.compiled_truth}\n${stored.timeline}`);
        const after = applyPageEdits(stored, [], true, [{ old_text: 'Visible line', new_text: 'Visible line' }], undefined, undefined, undefined, hiddenAfter);
        const nextRevision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const next = await call(unlisted, 'edit_page', { slug, expected_revision: nextRevision, edits: [{ old_text: 'Visible line', new_text: 'Changed line' }] });
        expect(next.isError).toBe(false);
        expect(next.text).not.toContain(SUMMARY);
        expect(next.text).not.toContain(DETAIL);
        expect(after.before).not.toContain(SUMMARY);
        expect(after.before).not.toContain(DETAIL);
      });
    }, 180_000);
  }

  test(`missing-section refusal never lists hidden indented heading (${kind})`, async () => {
    await fixture(kind, async () => {
      const slug = 'notes/heading-parent';
      const revision = await put(slug, `# Public heading\nPublic text\n${hidden()}\n  ## hiddenheadingcanary\n\n## Other\nOther text`);
      const out = await call(unlisted, 'edit_page', { slug, expected_revision: revision, section: { heading: 'Absent heading', mode: 'replace', content: 'Replacement' } });
      expect([out.isError, out.body.code]).toEqual([true, 'edit_no_match']);
      expect(out.text).toContain('Public heading');
      expect(out.text).not.toContain('hiddenheadingcanary');
      expect(out.text).not.toContain(SUMMARY);
    });
  }, 180_000);

  test(`probing across a hidden citation is indistinguishable from a page without it (${kind})`, async () => {
    await fixture(kind, async () => {
    // A caller must not learn where hidden text sits: the same old_text answers the same no_match whether the
    // hidden citation is there or not, and a within range that would measure hidden text answers the same
    // shape refusal as a malformed range.
    const withHidden = await put('notes/probe-parent', `Public before\n${hidden()}\nPublic end`);
    const without = await put('notes/probe-parent-empty', 'Public before\n\nPublic end');
    const acrossHidden = await call(unlisted, 'edit_page', { slug: 'notes/probe-parent', expected_revision: withHidden, edits: [{ old_text: 'Public before\nPublic end', new_text: 'x' }] });
    const acrossEmpty = await call(unlisted, 'edit_page', { slug: 'notes/probe-parent-empty', expected_revision: without, edits: [{ old_text: 'Public before\nPublic end', new_text: 'x' }] });
    expect([acrossHidden.isError, acrossHidden.body.code, acrossHidden.body.message]).toEqual([acrossEmpty.isError, acrossEmpty.body.code, acrossEmpty.body.message]);
    expect([acrossHidden.isError, acrossHidden.body.code]).toEqual([true, 'edit_no_match']);
    // A crafted within range reaching past hidden text answers the generic range-shape refusal.
    const shapeRefusal = await call(unlisted, 'edit_page', { slug: 'notes/probe-parent', expected_revision: withHidden, edits: [{ old_text: 'Public end', new_text: 'x' }], within: { byte_start: 0, byte_end: 20 } });
    const malformed = await call(unlisted, 'edit_page', { slug: 'notes/probe-parent', expected_revision: withHidden, edits: [{ old_text: 'Public end', new_text: 'x' }], within: { byte_start: 99, byte_end: 3 } });
    expect([shapeRefusal.isError, shapeRefusal.body.code, shapeRefusal.body.message]).toEqual([true, 'edit_invalid', malformed.body.message]);
    });
  }, 180_000);

  test(`first visible character after an opening hidden citation is editable (${kind})`, async () => {
    await fixture(kind, async () => {
      const slug = 'notes/first-visible-parent';
      const revision = await put(slug, `${hidden()}\nVisible line`);
      const out = await call(unlisted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Visible', new_text: 'Changed' }] });
      expect(out.isError).toBe(false);
      expect(out.text).not.toContain(SUMMARY);
      expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toBe(`${hidden()}\nChanged line`);
    });
  }, 180_000);
}
