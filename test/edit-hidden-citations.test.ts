/**
 * edit_page over a page that cites a page the writer cannot read: the citation block renders as nothing in the edit
 * view, old_text never matches inside or across it, its bytes survive every edit, and a section that holds it is
 * refused exactly as a section that does not exist. A writer who can read the cited page edits as before.
 */
import { expect, test, beforeAll, afterAll } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Page } from '../src/core/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setTokenMinTrust } from '../src/core/trust/min-trust.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { applyPageEdits, applyPageSectionEdit } from '../src/core/persistence/page-edit.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { createHash } from 'node:crypto';

const CITED = 'notes/cited-private';
const HIDDEN = `- **2025-06-18** | ${CITED} — hiddenword\n  private-detail`;
const VISIBLE = '- **2025-06-19** | Visible entry';

type Auth = Record<string, unknown>;

// One shared PGLite engine for the file's PGLite arm (created in beforeAll,
// disconnected in afterAll); each test gets fresh per-test data via
// resetPgliteState. Each PostgreSQL test gets its own isolated database.
let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  await pgliteEngine?.disconnect();
});

async function open(kind: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close(): Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  await resetPgliteState(pgliteEngine);
  return { engine: pgliteEngine, close: async () => {} };
}

async function setup(engine: BrainEngine): Promise<{ unlisted: Auth; reader: Auth; owner: Auth }> {
  await engine.setConfig('sync.write_through', 'false');
  for (const m of ['owner-example', 'reader-example', 'unlisted-example']) await addMember(engine, m);
  await setOwner(engine, 'owner-example');
  __resetPrivateVisibilityCacheForTests();
  const out: Record<string, Auth> = {};
  for (const [caller, member] of [['owner', 'owner-example'], ['reader', 'reader-example'], ['unlisted', 'unlisted-example']] as const) {
    const m = await mintLegacyToken(engine, { name: `edit-hidden-${caller}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: m.id }, { member });
    out[caller] = { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  }
  await engine.putPage(CITED, { type: 'note', title: 'Cited', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: ['owner-example', 'reader-example'] } }, { sourceId: 'default' });
  return out as { unlisted: Auth; reader: Auth; owner: Auth };
}

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* text result */ }
  return { isError: out.isError === true, text, body };
}

async function put(engine: BrainEngine, slug: string, truth: string, timeline = ''): Promise<string> {
  await engine.putPage(slug, { type: 'note', title: 'Parent', compiled_truth: truth, timeline, frontmatter: {} }, { sourceId: 'default' });
  return (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
}

async function stored(engine: BrainEngine, slug: string): Promise<{ truth: string; timeline: string }> {
  const page = await engine.getPage(slug, { sourceId: 'default' });
  return { truth: page!.compiled_truth, timeline: page!.timeline ?? '' };
}

/** The reference view: the body with the hidden citation block (bullet and its indented lines) removed, lines rejoined. */
function withoutHidden(body: string): string {
  const lines = body.split('\n'), kept: string[] = [];
  let inHidden = false;
  for (const line of lines) {
    if (line.includes(`| ${CITED} —`)) { inHidden = true; continue; }
    if (inHidden && /^\s+\S/.test(line)) continue;
    inHidden = false;
    kept.push(line);
  }
  return kept.join('\n');
}

for (const kind of testBackends()) {
  test(`edit_page never matches inside or across a hidden citation, and keeps its bytes (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const { unlisted, reader } = await setup(engine);
      const slug = 'notes/parent-edit';
      const truth = `Intro line\n${HIDDEN}\nAfter line\nAfter line`;
      let revision = await put(engine, slug, truth);

      // Quoting the hidden block does not match it.
      const inside = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'hiddenword', new_text: 'x' }] });
      expect([inside.isError, inside.body.code]).toEqual([true, 'edit_no_match']);
      // Text that runs across the hidden block answers like text that is not there (no_match, indistinguishable
      // from a page without the citation), so a caller cannot probe where hidden text sits.
      const across = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'Intro line\nAfter line', new_text: 'x' }] });
      expect([across.isError, across.body.code]).toEqual([true, 'edit_no_match']);
      expect(await stored(engine, slug)).toEqual({ truth, timeline: '' });

      // Offsets after the hidden block: both visible matches after it change, the block stays byte for byte.
      const after = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'After line', new_text: 'After edited', expect_matches: 2 }] });
      expect([after.isError, after.body.code]).toEqual([false, undefined]);
      expect(await stored(engine, slug)).toEqual({ truth: `Intro line\n${HIDDEN}\nAfter edited\nAfter edited`, timeline: '' });
      expect(JSON.stringify(after.body)).not.toContain('hiddenword');
      expect(JSON.stringify(after.body)).not.toContain('private-detail');

      // A writer who can read the cited page still edits across it.
      revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const allowed = await call(engine, reader, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: 'hiddenword\n  private-detail\nAfter', new_text: 'readerword\nAfter' }] });
      expect([allowed.isError, allowed.body.code]).toEqual([false, undefined]);
      expect((await stored(engine, slug)).truth).toBe(`Intro line\n- **2025-06-18** | ${CITED} — readerword\nAfter edited\nAfter edited`);
    } finally {
      await close();
    }
  }, 180_000);

  test(`no extra newline when a hidden citation ends the body or opens the timeline (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const { unlisted } = await setup(engine);
      const slug = 'notes/parent-ends';
      const truth = `Intro line\n${HIDDEN}`, timeline = `${HIDDEN}\n${VISIBLE}`;
      const revision = await put(engine, slug, truth, timeline);
      const edited = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, edits: [
        { old_text: 'Intro line', new_text: 'Intro edited' }, { old_text: 'Visible entry', new_text: 'Visible edited' }] });
      expect([edited.isError, edited.body.code]).toEqual([false, undefined]);
      expect(await stored(engine, slug)).toEqual({ truth: `Intro edited\n${HIDDEN}`, timeline: `${HIDDEN}\n- **2025-06-19** | Visible edited` });
      // The receipt diff is the caller's view: the edited line sits right against the timeline marker, no hidden text.
      const diff = String(edited.body.diff);
      expect(diff).toContain('-Intro line\n+Intro edited\n \n <!-- timeline -->\n \n-- **2025-06-19** | Visible entry\n+- **2025-06-19** | Visible edited\n');
      expect(diff).not.toContain('hiddenword');
    } finally {
      await close();
    }
  }, 180_000);

  test(`a section holding a hidden citation is refused as a missing section (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const { unlisted, reader } = await setup(engine);
      const slug = 'notes/parent-section';
      const truth = `# Parent\n\nPublic.\n\n## Citation\n\n${HIDDEN}\n\n## Other\n\nOther body.`;
      const revision = await put(engine, slug, truth);
      const hidden = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, section: { heading: 'Citation', mode: 'replace', content: 'Gone.' } });
      const missing = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, section: { heading: 'Nowhere', mode: 'replace', content: 'Gone.' } });
      expect([hidden.isError, hidden.body.code]).toEqual([true, 'edit_no_match']);
      const same = (r: typeof hidden, heading: string) => ({ ...r.body, request_id: undefined, message: String(r.body.message).replace(JSON.stringify(heading), 'H'), error: undefined });
      expect(same(hidden, 'Citation')).toEqual(same(missing, 'Nowhere'));
      const append = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, section: { heading: 'Citation', mode: 'append', content: 'More.' } });
      expect([append.isError, append.body.code]).toEqual([true, 'edit_no_match']);
      expect((await stored(engine, slug)).truth).toBe(truth);
      // A section without the hidden citation, and the same section for a reader of the cited page, still edit.
      const other = await call(engine, unlisted, 'edit_page', { slug, expected_revision: revision, section: { heading: 'Other', mode: 'replace', content: 'New other.' } });
      expect([other.isError, other.body.code]).toEqual([false, undefined]);
      const next = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const allowed = await call(engine, reader, 'edit_page', { slug, expected_revision: next, section: { heading: 'Citation', mode: 'replace', content: 'Reader text.' } });
      expect([allowed.isError, allowed.body.code]).toEqual([false, undefined]);
    } finally {
      await close();
    }
  }, 180_000);
}

const tailSha = (text: string) => { const raw = Buffer.from(text, 'utf8'); return createHash('sha256').update(raw.subarray(Math.max(0, raw.length - 4096))).digest('hex'); };

for (const kind of testBackends()) {
  test(`append_page tail checks never grade a guess of a hidden citation (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const { unlisted, reader, owner } = await setup(engine);
      await engine.setConfig('pages.segmented_storage', 'on');
      const inline = 'notes/parent-append', segmented = 'notes/parent-append-segmented';
      const timeline = `${VISIBLE}\n${HIDDEN}`;
      const bigTruth = `${'filler line\n'.repeat(120_000)}${HIDDEN}`;
      await put(engine, inline, 'Body.', timeline);
      await createSegmentedPage(engine, { slug: segmented, truth: bigTruth });
      for (const [slug, region] of [[inline, timeline], [segmented, bigTruth]] as const) {
        // A right guess of the tail is refused exactly like a wrong one, and the refusal carries no digest.
        const right = await call(engine, unlisted, 'append_page', { slug, text: 'x', expected_tail_sha256: tailSha(region), request_id: crypto.randomUUID() });
        const wrong = await call(engine, unlisted, 'append_page', { slug, text: 'x', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
        expect([slug, right.body.code, wrong.body.code]).toEqual([slug, 'tail_changed', 'tail_changed']);
        for (const r of [right, wrong]) {
          expect(JSON.stringify(r.body)).not.toContain(tailSha(region));
          expect(JSON.parse(String(r.body.detail)).current_tail_sha256).toBeNull();
        }
        // A reader of the cited page, and the owner, still get the digest and append against it.
        const told = await call(engine, reader, 'append_page', { slug, text: 'x', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
        expect(JSON.parse(String(told.body.detail)).current_tail_sha256).toBe(tailSha(region));
        const ok = await call(engine, owner, 'append_page', { slug, text: 'owner-added', expected_tail_sha256: tailSha(region), request_id: crypto.randomUUID() });
        expect([slug, ok.isError, ok.body.code]).toEqual([slug, false, undefined]);
      }
    } finally {
      await close();
    }
  }, 300_000);

  for (const restriction of ['token-floor', 'held-rederive', 'global-filter'] as const) {
    test(`append_page tail digest withheld for a ${restriction} citation (${kind})`, async () => {
      const { engine, close } = await open(kind);
      try {
        const { unlisted, reader } = await setup(engine);
        await engine.setConfig('pages.segmented_storage', 'on');
        // A citation hidden by a trust floor, a re-derivation hold or the global filter, never by readable_by: the
        // same credential that cannot read the cited page must not get the tail digest from its refusal either.
        if (restriction === 'token-floor') {
          await setTokenMinTrust(engine, (unlisted.principal as { id: string }).id, 'user_confirmed');
          (unlisted as Record<string, unknown>).minTrust = 'user_confirmed';
        }
        const cited = `notes/source-${restriction}`;
        await put(engine, cited, 'Source content.');
        if (restriction !== 'held-rederive') await engine.executeRaw('UPDATE pages SET trust_tier = $1 WHERE source_id = $2 AND slug = $3', ['external_untrusted', 'default', cited]);
        else {
          const page = (await engine.getPage(cited, { sourceId: 'default' }))!;
          await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'synthetic-hold')", [String(page.id)]);
        }
        if (restriction === 'global-filter') await engine.setConfig('trust.read_policy', 'filter');
        try {
          const denied = await call(engine, unlisted, 'get_page', { slug: cited });
          expect([denied.isError, denied.body.code]).toEqual([true, 'page_not_found']);
          const timeline = `${VISIBLE}\n- **2025-06-18** | ${cited} — hiddenword\n  private-detail`;
          const slug = `notes/parent-append-${restriction}`;
          await put(engine, slug, 'Body.', timeline);
          const right = await call(engine, unlisted, 'append_page', { slug, text: 'x', expected_tail_sha256: tailSha(timeline), request_id: crypto.randomUUID() });
          const wrong = await call(engine, unlisted, 'append_page', { slug, text: 'x', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
          expect([right.body.code, wrong.body.code]).toEqual(['tail_changed', 'tail_changed']);
          for (const r of [right, wrong]) {
            expect(JSON.stringify(r.body)).not.toContain(tailSha(timeline));
            expect(JSON.parse(String(r.body.detail)).current_tail_sha256).toBeNull();
          }
          expect((await stored(engine, slug)).truth).toBe('Body.');
          // A hold or the filter hides the cited page from every remote caller: their digests are withheld too. A
          // caller without the restriction (the token-floor case) still gets the digest and appends against it.
          const told = await call(engine, reader, 'append_page', { slug, text: 'x', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
          if (restriction === 'token-floor') expect(JSON.parse(String(told.body.detail)).current_tail_sha256).toBe(tailSha(timeline));
          else expect(JSON.parse(String(told.body.detail)).current_tail_sha256).toBeNull();
        } finally { if (restriction === 'global-filter') await engine.setConfig('trust.read_policy', 'label'); }
      } finally {
        await close();
      }
    }, 180_000);
  }
}

for (const kind of testBackends()) {
  test(`a segmented page with a hidden citation refuses the remote edit whole (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const { unlisted, reader } = await setup(engine);
      const slug = 'notes/parent-edit-segmented';
      await createSegmentedPage(engine, { slug, truth: `Intro line\n${'filler line\n'.repeat(120_000)}${HIDDEN}\n` });
      const snap = async () => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const before = { revision: await snap() };
      const refused = await call(engine, unlisted, 'edit_page', { slug, expected_revision: before?.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }] });
      expect([refused.isError, refused.body.code]).toEqual([true, 'edit_protected_span']);
      expect(JSON.stringify(refused.body)).not.toContain('hiddenword');
      expect(await snap()).toBe(before.revision);
      const allowed = await call(engine, reader, 'edit_page', { slug, expected_revision: before?.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }] });
      expect([allowed.isError, allowed.body.code]).toEqual([false, undefined]);
    } finally {
      await close();
    }
  }, 300_000);
}

test('the edit view equals the page bytes with the hidden citation removed', () => {
  const page = { slug: 'notes/view', source_id: 'default', type: 'note', title: 'View', frontmatter: {},
    compiled_truth: `Lead\n${HIDDEN}\n\nMiddle\n${HIDDEN}`, timeline: `${HIDDEN}\n${VISIBLE}\n${HIDDEN}\n` } as unknown as Page;
  const hidden = new Set([CITED]);
  const reference = serializePageToMarkdown({ ...page, compiled_truth: withoutHidden(page.compiled_truth), timeline: withoutHidden(page.timeline ?? '') }, []);
  const edit = applyPageEdits(page, [], true, [{ old_text: 'Middle', new_text: 'Mid' }], undefined, undefined, undefined, hidden);
  expect(edit.before).toBe(reference);
  expect(edit.after).toBe(reference.replace('Middle', 'Mid'));
  expect(edit.content).toBe(serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth.replace('Middle', 'Mid') }, []));
  // A whole hidden timeline renders with no timeline marker, as an empty timeline does.
  const onlyHidden = { ...page, timeline: HIDDEN } as Page;
  expect(applyPageEdits(onlyHidden, [], true, [{ old_text: 'Lead', new_text: 'L' }], undefined, undefined, undefined, hidden).before)
    .toBe(serializePageToMarkdown({ ...onlyHidden, compiled_truth: withoutHidden(onlyHidden.compiled_truth), timeline: '' }, []));
  const section = applyPageSectionEdit({ ...page, compiled_truth: `## Keep\n\nOld.\n\n## Cite\n\n${HIDDEN}` } as Page, [], true,
    { heading: 'Keep', mode: 'replace', content: 'New.' }, undefined, undefined, hidden);
  expect(section.before).not.toContain('hiddenword');
  expect(section.content).toContain(HIDDEN);
});
