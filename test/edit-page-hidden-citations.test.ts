/**
 * edit_page must not leak — or let a caller match, measure, or wipe — the
 * citation blocks whose source page the caller cannot read. The caller's edit
 * view, its diff and the retained write receipt render those blocks as
 * nothing, exactly as get_page's read drops them; old_text never matches into
 * them (they read as absent, no oracle), a `within` that reaches past one is
 * refused, and a section replace over one is refused like a protected fence,
 * so their stored bytes publish untouched. A caller who can read every cited
 * page keeps the exact prior bytes and behavior. The put_page round-trip
 * refusal no longer tells a writer that a get_page read keeps the stored
 * text: that round trip now drops hidden citation bullets.
 */
import { beforeAll, afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { applyPageEdits, applyPageSectionEdit, editableView, hiddenEditSources } from '../src/core/persistence/page-edit.ts';
import { materializedMarker } from '../src/core/timeline-marker.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../src/core/takes-fence.ts';

const OWNER = 'owner-example';
const READER = 'reader-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/editpath-hidden-source';
const PUBLIC = 'notes/editpath-public-source';
const SECRET = 'canary-editpath-hidden-detail';
const SECTION_SECRET = 'canary-editpath-section-secret';

const citation = (date: string, secret: string) => `- **${date}** | ${HIDDEN} — ${secret}`;
const PARENT_BODY = `# Public\n\npublic alpha\n\n${citation('2026-01-05', SECRET)}\n  canary indented continuation line\n\npublic beta`;
// Two hidden citation blocks with no line between them, then public text an unrelated edit rewrites.
const ADJACENT_BODY = `# Adjacent\n\n${citation('2026-01-07', SECRET)}\n${citation('2026-01-08', SECRET)}\n  canary adjacent continuation\n\npublic alpha`;
const SECTION_BODY = `# Section parent\n\nintro before section\n\n## Details\n\nsection body one\n\n${citation('2026-02-06', SECTION_SECRET)}\n\nsection body two\n`;
const CHAT_BODY = `---\ntitle: Editpath chat\n---\n\n{"type": "tool_use", "id": "t1", "name": "demo_tool", "input": {"path": "x"}}\n\n${citation('2026-03-07', SECRET)}\n`;


// An inline `[Source: …]` paragraph (single-line and wrapped) and a materialized marker above a hidden bullet are
// hidden from the edit view exactly as get_page's read drops them.
const INLINE_ONE = 'canary-editpath-inline-single';
const INLINE_WRAP = 'canary-editpath-inline-wrapped';
const MARKER_BULLET = 'canary-editpath-marker-bullet';
const PUBLIC_BULLET = 'canary-editpath-public-bullet';
const INLINE_SECTION = 'canary-editpath-inline-section';
const HIDDEN_MARKER = materializedMarker({ date: '2026-04-03', source: HIDDEN, summary: MARKER_BULLET });
const PUBLIC_MARKER = materializedMarker({ date: '2026-04-06', source: PUBLIC, summary: PUBLIC_BULLET });
const INLINE_BODY = `# Inline\n\npublic alpha\n\nInline fact ${INLINE_ONE} was reported. [Source: ${HIDDEN}, 2026-04-01]\n\nWrapped note ${INLINE_WRAP} continues [Source: ${HIDDEN},\n2026-04-02] closing words\n\n${HIDDEN_MARKER}\n${citation('2026-04-03', MARKER_BULLET)}\n\n${PUBLIC_MARKER}\n- **2026-04-06** | ${PUBLIC} — ${PUBLIC_BULLET}\n\npublic beta`;
const INLINE_SECTION_BODY = `# Inline section\n\nintro before section\n\n## Details\n\nsection one\n\nInline secret ${INLINE_SECTION} here. [Source: ${HIDDEN}, 2026-04-05]\n\nsection two\n`;
const INLINE_SECRETS = [INLINE_ONE, INLINE_WRAP, MARKER_BULLET, HIDDEN, materializedMarker({ date: '2026-04-03', source: HIDDEN, summary: MARKER_BULLET }).replace(/^.*v1 (\w+).*$/, '$1')];

// The parser context around a hidden block is editable text: its newline, an opening fence or comment above it.
const CONTEXT_SECTION_BODY = `# Context section\n\n## Notes\n\nnotes one\n\n## Details\n\nsection body one\n\n${citation('2026-05-02', SECRET)}\n  canary context continuation\n\nsection body two\n`;
const CONTEXT_SLUGS = ['people/editpath-context-newline', 'people/editpath-context-fence', 'people/editpath-context-takes', 'people/editpath-context-benign', 'people/editpath-guess-right', 'people/editpath-guess-wrong', 'people/editpath-put-unlisted', 'people/editpath-put-reader'];
// A caller who guesses a hidden block exactly and writes that copy elsewhere must learn nothing: the original block
// must still read as itself, where it was, so a right guess and a wrong guess get the same refusal.
const HIDDEN_BLOCK = `${citation('2026-01-05', SECRET)}\n  canary indented continuation line`;
const WRONG_BLOCK = `${citation('2026-01-05', 'canary-editpath-wrong-guess')}\n  canary indented continuation line`;
const fenceAndCopy = (copy: string) => [
  { old_text: 'public alpha', new_text: `public alpha\n\n${copy}\n\n${FACTS_FENCE_BEGIN}` },
  { old_text: 'public beta', new_text: `${FACTS_FENCE_END}\n\npublic beta` },
];

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

type Call = { isError: boolean; text: string; body: Record<string, unknown> };

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>): Promise<Call> {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, unknown>;
  try {
    const lines = text.trimEnd().split('\n');
    const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
    body = JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n')) as Record<string, unknown>;
  } catch {
    body = { text };
  }
  return { isError: out.isError === true, text, body };
}

const remote = (engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) => call(engine, auth, name, params);
const local = (engine: BrainEngine, name: string, params: Record<string, unknown>) => call(engine, null, name, params);

const snapshotOf = async (engine: BrainEngine, slug: string) => {
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  if (!snap) throw new Error(`no snapshot for ${slug}`);
  return snap;
};

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let unlisted: Auth;
  let reader: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    };
    unlisted = await mint('editpath-unlisted', UNLISTED);
    reader = await mint('editpath-reader', READER);
    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Editpath hidden source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, READER] },
    }, { sourceId: 'default' });
    await engine.putPage(PUBLIC, { type: 'note', title: 'Editpath public source', compiled_truth: 'The source is public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('people/editpath-inline-parent', { type: 'person', title: 'Editpath inline parent', compiled_truth: INLINE_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('people/editpath-inline-remote', { type: 'person', title: 'Editpath inline remote', compiled_truth: INLINE_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('people/editpath-inline-section', { type: 'person', title: 'Editpath inline section', compiled_truth: INLINE_SECTION_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    for (const slug of ['people/editpath-oracle-parent', 'people/editpath-preserve-parent', 'people/editpath-remote-edit-parent', 'people/editpath-reader-parent']) {
      await engine.putPage(slug, { type: 'person', title: 'Editpath parent', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    }
    for (const slug of CONTEXT_SLUGS) {
      await engine.putPage(slug, { type: 'person', title: 'Editpath context parent', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    }
    await engine.putPage('people/editpath-context-section', { type: 'person', title: 'Editpath context section', compiled_truth: CONTEXT_SECTION_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('people/editpath-adjacent-parent', { type: 'person', title: 'Editpath adjacent parent', compiled_truth: ADJACENT_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('people/editpath-section-parent', { type: 'person', title: 'Editpath section parent', compiled_truth: SECTION_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('notes/editpath-chat', { type: 'chat', title: 'Editpath chat', compiled_truth: CHAT_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
  }, 240_000);
  afterAll(async () => { await close(); });

  test(`hiddenEditSources names exactly the unreadable cited source (${kind})`, async () => {
    // Namespace import so the suite still loads (and every other test runs) on a tree without the fix.
    const mod = (await import('../src/core/persistence/page-edit.ts')) as unknown as Record<string, unknown>;
    const hiddenEditSources = mod.hiddenEditSources as
      | ((engine: BrainEngine, sourceId: string, page: { compiled_truth?: string | null; timeline?: string | null }) => Promise<Set<string>>)
      | undefined;
    if (!hiddenEditSources) { expect('hiddenEditSources export').toBe('present on page-edit.ts'); return; }
    const snap = await snapshotOf(engine, 'people/editpath-preserve-parent');
    const hidden = await hiddenEditSources(engine, snap.page.source_id, snap.page);
    expect([...hidden]).toEqual([HIDDEN]);
    expect(citation('2026-01-05', SECRET)).toContain(HIDDEN);
  }, 120_000);

  test(`a caller who can read every cited page keeps byte-identical view and content (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-preserve-parent');
    const noSet = applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: 'ALPHA' }]);
    const emptySet = applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: 'ALPHA' }], undefined, undefined, undefined, new Set());
    expect(emptySet).toEqual(noSet);
    expect(noSet.before).toContain(citation('2026-01-05', SECRET));
    const sectionNoSet = applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Public', mode: 'replace', content: 'rewritten' });
    const sectionEmptySet = applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Public', mode: 'replace', content: 'rewritten' }, undefined, undefined, new Set());
    expect(sectionEmptySet).toEqual(sectionNoSet);
  }, 120_000);

  test(`the edit view hides the unreadable citation block and keeps its stored bytes (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-preserve-parent');
    const hidden = new Set([HIDDEN]);
    const view = editableView(snap.page, snap.tags, true, hidden);
    expect(view).not.toContain(SECRET);
    expect(view).not.toContain(HIDDEN);
    expect(view).toContain('public alpha');
    expect(view).toContain('public beta');
    const edited = applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: 'ALPHA' }], undefined, undefined, undefined, hidden);
    expect(edited.before).not.toContain(SECRET);
    expect(edited.after).not.toContain(SECRET);
    expect(edited.content).toContain(citation('2026-01-05', SECRET));
    expect(edited.content).toContain('ALPHA');
  }, 120_000);

  test(`an edit elsewhere keeps adjacent hidden citation blocks byte for byte (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-adjacent-parent');
    const edits = [{ old_text: 'public alpha', new_text: 'ALPHA' }];
    const whole = applyPageEdits(snap.page, snap.tags, true, edits);
    const hidden = applyPageEdits(snap.page, snap.tags, true, edits, undefined, undefined, undefined, new Set([HIDDEN]));
    expect(hidden.content).toBe(whole.content);
    expect(hidden.content).toContain(`${citation('2026-01-07', SECRET)}\n${citation('2026-01-08', SECRET)}\n`);
  }, 120_000);

  test(`old_text never matches into the hidden citation bytes (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-oracle-parent');
    const hidden = new Set([HIDDEN]);
    for (const oldText of [SECRET, 'canary indented continuation line']) {
      let error: OperationError | undefined;
      try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: oldText, new_text: 'x' }], undefined, undefined, undefined, hidden); }
      catch (e) { error = e as OperationError; }
      expect(error?.code).toBe('edit_no_match');
    }
    // A match that would glue text across a hidden block is refused, never spliced.
    let glue: OperationError | undefined;
    try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha\n\n\npublic beta', new_text: 'joined' }], undefined, undefined, undefined, hidden); }
    catch (e) { glue = e as OperationError; }
    expect(glue?.code).toBe('edit_protected_span');
  }, 120_000);

  test(`a within that reaches past the hidden citation bytes is refused (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-oracle-parent');
    const hidden = new Set([HIDDEN]);
    let error: OperationError | undefined;
    try {
      applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: 'ALPHA' }], { byte_start: 0, byte_end: 4096 }, undefined, undefined, hidden);
    } catch (e) { error = e as OperationError; }
    expect(error?.code).toBe('edit_invalid');
    expect(error?.message).toContain('within reaches past text this caller cannot see');
  }, 120_000);

  test(`a section replace over a hidden citation is refused and nothing is written (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-section-parent');
    const hidden = new Set([HIDDEN]);
    let error: OperationError | undefined;
    try { applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Details', mode: 'replace', content: 'wiped' }, undefined, undefined, hidden); }
    catch (e) { error = e as OperationError; }
    expect(error?.code).toBe('protected_fence_in_section');
    // append/prepend into the same section is refused too, exactly as it is for a protected fence.
    let appendError: OperationError | undefined;
    try { applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Details', mode: 'append', content: 'more' }, undefined, undefined, hidden); }
    catch (e) { appendError = e as OperationError; }
    expect(appendError?.code).toBe('protected_fence_in_section');
  }, 120_000);

  test(`remote edit_page refuses old_text quoted from a hidden citation and stores nothing (${kind})`, async () => {
    const page = await remote(engine, unlisted, 'get_page', { slug: 'people/editpath-oracle-parent', include_content: true });
    expect(page.isError).toBe(false);
    expect((page.body as { content?: string }).content).not.toContain(SECRET);
    const refused = await remote(engine, unlisted, 'edit_page', {
      slug: 'people/editpath-oracle-parent', expected_revision: (page.body as { revision: string }).revision,
      request_id: 'editpath-oracle-probe', edits: [{ old_text: SECRET, new_text: 'replaced' }],
    });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('edit_no_match');
    expect(refused.text).not.toContain(SECRET);
    const stored = await local(engine, 'get_page', { slug: 'people/editpath-oracle-parent', include_content: true });
    expect((stored.body as { content: string }).content).toContain(citation('2026-01-05', SECRET));
  }, 180_000);

  test(`a remote edit elsewhere keeps the stored citation bytes and the receipt diff hides them (${kind})`, async () => {
    const page = await remote(engine, unlisted, 'get_page', { slug: 'people/editpath-remote-edit-parent', include_content: true });
    const content = (page.body as { content: string }).content;
    expect(content).not.toContain(SECRET);
    const done = await remote(engine, unlisted, 'edit_page', {
      slug: 'people/editpath-remote-edit-parent', expected_revision: (page.body as { revision: string }).revision,
      request_id: 'editpath-preserve-edit', edits: [{ old_text: 'public alpha', new_text: 'ALPHA' }],
    });
    expect({ isError: done.isError, text: done.text }).toMatchObject({ isError: false });
    expect(done.text).not.toContain(SECRET);
    expect(done.text).not.toContain(HIDDEN);
    const stored = await local(engine, 'get_page', { slug: 'people/editpath-remote-edit-parent', include_content: true });
    const after = (stored.body as { content: string }).content;
    expect(after).toContain(citation('2026-01-05', SECRET));
    expect(after).toContain('  canary indented continuation line');
    expect(after).toContain('ALPHA');
  }, 180_000);

  test(`a caller who can read every cited page still matches the citation bytes (${kind})`, async () => {
    const page = await remote(engine, reader, 'get_page', { slug: 'people/editpath-reader-parent', include_content: true });
    expect((page.body as { content: string }).content).toContain(SECRET);
    const done = await remote(engine, reader, 'edit_page', {
      slug: 'people/editpath-reader-parent', expected_revision: (page.body as { revision: string }).revision,
      request_id: 'editpath-reader-edit', edits: [{ old_text: citation('2026-01-05', SECRET), new_text: citation('2026-01-05', 'reader-rewrote') }],
    });
    expect({ isError: done.isError, text: done.text }).toMatchObject({ isError: false });
    const stored = await local(engine, 'get_page', { slug: 'people/editpath-reader-parent', include_content: true });
    expect((stored.body as { content: string }).content).toContain('reader-rewrote');
  }, 180_000);

  test(`remote section replace over the section holding a hidden citation is refused (${kind})`, async () => {
    const page = await remote(engine, unlisted, 'get_page', { slug: 'people/editpath-section-parent', include_content: true });
    expect((page.body as { content: string }).content).not.toContain(SECTION_SECRET);
    const refused = await remote(engine, unlisted, 'edit_page', {
      slug: 'people/editpath-section-parent', expected_revision: (page.body as { revision: string }).revision,
      request_id: 'editpath-section-wipe', section: { heading: 'Details', mode: 'replace', content: 'wiped by caller' },
    });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('protected_fence_in_section');
    const stored = await local(engine, 'get_page', { slug: 'people/editpath-section-parent', include_content: true });
    expect((stored.body as { content: string }).content).toContain(citation('2026-02-06', SECTION_SECRET));
    expect((stored.body as { content: string }).content).toContain('section body one');
  }, 180_000);

  test(`the put_page round-trip refusal no longer claims a get_page read keeps the stored text (${kind})`, async () => {
    // The writer's summarized round trip: the read's tool-call block arrives as its summary (get_page's reading
    // shape), and the page also cites a page this writer cannot read, so writing the read back would drop it.
    const content = CHAT_BODY.replace('{"type": "tool_use", "id": "t1", "name": "demo_tool", "input": {"path": "x"}}',
      '[tool call: demo_tool, arguments omitted]');
    expect(content).toContain('arguments omitted');
    const read = await remote(engine, unlisted, 'get_page', { slug: 'notes/editpath-chat', include_content: true });
    const revision = (read.body as { revision: string }).revision;
    const refused = await remote(engine, unlisted, 'put_page', {
      slug: 'notes/editpath-chat', expected_revision: revision,
      request_id: 'editpath-chat-roundtrip', content,
    });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('invalid_params');
    expect(refused.text).toContain('would replace the stored calls with their summaries');
    expect(refused.text).not.toContain('its content keeps the stored text');
    expect(refused.text).toContain('citation');
    const stored = await local(engine, 'get_page', { slug: 'notes/editpath-chat', include_content: true });
    expect((stored.body as { content: string }).content).toContain(citation('2026-03-07', SECRET));
  }, 180_000);

  // A whole-page put_page cannot carry blocks its writer's read dropped, so a partial view written back would delete
  // them. The write is refused whatever the content holds (a guessed copy too, so it confirms no guess); a writer who
  // reads every cited page still replaces the page.
  test(`a whole-page put_page after a partial get_page view is refused and keeps the hidden blocks (${kind})`, async () => {
    const slug = 'people/editpath-put-unlisted';
    const read = await remote(engine, unlisted, 'get_page', { slug, include_content: true });
    const { content: seen, revision } = read.body as { content: string; revision: string };
    expect(seen).not.toContain(SECRET);
    expect(seen).toContain('public alpha');
    const attempts = [seen.replace('public alpha', 'public ALPHA'), seen.replace('public alpha', `public alpha\n\n${HIDDEN_BLOCK}`),
      seen.replace('public alpha', `public alpha\n\n${WRONG_BLOCK}`)];
    const refusals: string[] = [];
    for (const [i, content] of attempts.entries()) {
      const out = await remote(engine, unlisted, 'put_page', { slug, expected_revision: revision, request_id: `editpath-put-${kind}-${i}`, content });
      expect(out.isError).toBe(true);
      expect(out.body.error).toBe('invalid_params');
      expect(out.text).toContain('cannot read');
      expect(out.text).not.toContain(SECRET);
      refusals.push(String((out.body as { message?: string }).message ?? out.text));
    }
    expect(new Set(refusals).size).toBe(1);
    const stored = await local(engine, 'get_page', { slug, include_content: true });
    expect((stored.body as { content: string }).content).toContain(HIDDEN_BLOCK);
    expect((stored.body as { content: string }).content).not.toContain('public ALPHA');
    // A writer who reads the cited page sees the whole body, and its whole-page replace still lands.
    const full = await remote(engine, reader, 'get_page', { slug: 'people/editpath-put-reader', include_content: true });
    const fullBody = full.body as { content: string; revision: string };
    expect(fullBody.content).toContain(SECRET);
    const ok = await remote(engine, reader, 'put_page', { slug: 'people/editpath-put-reader', expected_revision: fullBody.revision,
      request_id: `editpath-put-reader-${kind}`, content: fullBody.content.replace('public alpha', 'public ALPHA') });
    expect(ok.isError).toBe(false);
    const after = await local(engine, 'get_page', { slug: 'people/editpath-put-reader', include_content: true });
    expect((after.body as { content: string }).content).toContain('public ALPHA');
    expect((after.body as { content: string }).content).toContain(HIDDEN_BLOCK);
  }, 180_000);

  test(`the edit view hides an inline hidden paragraph, a wrapped one, and the marker above a hidden bullet (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-inline-parent');
    const hidden = await hiddenEditSources(engine, snap.page.source_id, snap.page);
    expect([...hidden]).toEqual([HIDDEN]);
    const view = editableView(snap.page, snap.tags, true, hidden);
    for (const secret of INLINE_SECRETS) expect(view).not.toContain(secret);
    expect(view).not.toContain('2026-04-02]');
    expect(view).toContain('public alpha');
    expect(view).toContain('public beta');
    // A marker over a bullet the caller may read stays with it.
    expect(view).toContain(PUBLIC_MARKER);
    expect(view).toContain(PUBLIC_BULLET);
    const edited = applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: 'ALPHA' }], undefined, undefined, undefined, hidden);
    for (const secret of INLINE_SECRETS) { expect(edited.before).not.toContain(secret); expect(edited.after).not.toContain(secret); }
    expect(edited.content).toContain(INLINE_BODY.replace('public alpha', 'ALPHA'));
    const whole = applyPageEdits(snap.page, snap.tags, false, [{ old_text: 'public alpha', new_text: 'ALPHA' }]);
    expect(whole.before).toContain(INLINE_ONE);
  }, 120_000);

  test(`old_text never matches into an inline hidden paragraph or a hidden bullet's marker (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-inline-parent');
    const hidden = new Set([HIDDEN]);
    const quotes = [INLINE_ONE, INLINE_WRAP, '2026-04-02] closing words', HIDDEN_MARKER, INLINE_SECRETS[4]!];
    for (const oldText of quotes) {
      let error: OperationError | undefined;
      try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: oldText, new_text: 'x' }], undefined, undefined, undefined, hidden); }
      catch (e) { error = e as OperationError; }
      expect({ oldText, code: error?.code }).toEqual({ oldText, code: 'edit_no_match' });
    }
    const view = editableView(snap.page, snap.tags, true, hidden);
    const across = view.slice(view.indexOf('public alpha'), view.indexOf('public beta') + 'public beta'.length);
    let glue: OperationError | undefined;
    try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: across, new_text: 'joined' }], undefined, undefined, undefined, hidden); }
    catch (e) { glue = e as OperationError; }
    expect(glue?.code).toBe('edit_protected_span');
  }, 120_000);

  test(`a section edit over a section holding a hidden inline paragraph is refused (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-inline-section');
    const hidden = await hiddenEditSources(engine, snap.page.source_id, snap.page);
    expect([...hidden]).toEqual([HIDDEN]);
    for (const mode of ['replace', 'append', 'prepend'] as const) {
      let error: OperationError | undefined;
      try { applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Details', mode, content: 'caller text' }, undefined, undefined, hidden); }
      catch (e) { error = e as OperationError; }
      expect({ mode, code: error?.code }).toEqual({ mode, code: 'protected_fence_in_section' });
    }
    const local = applyPageSectionEdit(snap.page, snap.tags, false, { heading: 'Details', mode: 'replace', content: 'caller text' });
    expect(local.content).toContain('caller text');
  }, 120_000);

  test(`remote edit_page keeps the stored inline paragraph and hides it from the diff, and refuses a section wipe (${kind})`, async () => {
    const page = await remote(engine, unlisted, 'get_page', { slug: 'people/editpath-inline-remote', include_content: true });
    const content = (page.body as { content: string }).content;
    for (const secret of INLINE_SECRETS) expect(content).not.toContain(secret);
    const done = await remote(engine, unlisted, 'edit_page', {
      slug: 'people/editpath-inline-remote', expected_revision: (page.body as { revision: string }).revision,
      request_id: 'editpath-inline-edit', edits: [{ old_text: 'public alpha', new_text: 'ALPHA' }],
    });
    expect({ isError: done.isError, text: done.text }).toMatchObject({ isError: false });
    for (const secret of INLINE_SECRETS) expect(done.text).not.toContain(secret);
    const stored = await local(engine, 'get_page', { slug: 'people/editpath-inline-remote', include_content: true });
    expect((stored.body as { content: string }).content).toContain(INLINE_BODY.replace('public alpha', 'ALPHA'));

    const sectionPage = await remote(engine, unlisted, 'get_page', { slug: 'people/editpath-inline-section', include_content: true });
    expect((sectionPage.body as { content: string }).content).not.toContain(INLINE_SECTION);
    const refused = await remote(engine, unlisted, 'edit_page', {
      slug: 'people/editpath-inline-section', expected_revision: (sectionPage.body as { revision: string }).revision,
      request_id: 'editpath-inline-section-wipe', section: { heading: 'Details', mode: 'replace', content: 'wiped by caller' },
    });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('protected_fence_in_section');
    const after = await local(engine, 'get_page', { slug: 'people/editpath-inline-section', include_content: true });
    expect((after.body as { content: string }).content).toContain(INLINE_SECTION);
    expect((after.body as { content: string }).content).toContain('section one');
  }, 180_000);

  // An accepted edit must leave every retained hidden citation recognized as one by the next read: its bytes are
  // protected, but the newline above it and any fence or comment opened above it are editable parser context.
  const refusedContextEdit = (slug: string, edits: Array<{ old_text: string; new_text: string }>, requestId: string, who: Auth = unlisted) =>
    remote(engine, who, 'get_page', { slug, include_content: true }).then(async page => {
      const refused = await remote(engine, who, 'edit_page', {
        slug, expected_revision: (page.body as { revision: string }).revision, request_id: requestId, edits,
      });
      const stored = await local(engine, 'get_page', { slug, include_content: true });
      const read = await remote(engine, who, 'get_page', { slug, include_content: true });
      return { refused, stored: (stored.body as { content: string }).content, read: read.text };
    });

  test(`an edit that deletes the newline above a hidden bullet is refused and the page is unchanged (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-oracle-parent');
    let error: OperationError | undefined;
    try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha\n\n', new_text: 'public alpha ' }], undefined, undefined, undefined, new Set([HIDDEN])); }
    catch (e) { error = e as OperationError; }
    expect(error?.code).toBe('edit_protected_span');
    expect(`${error?.message} ${error?.suggestion} ${error?.detail}`).not.toContain(SECRET);

    const slug = 'people/editpath-context-newline';
    const { refused, stored, read } = await refusedContextEdit(slug, [{ old_text: 'public alpha\n\n', new_text: 'public alpha ' }], 'editpath-context-newline');
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('edit_protected_span');
    expect(refused.text).not.toContain(SECRET);
    expect(refused.text).not.toContain(HIDDEN);
    expect(stored).toContain(`public alpha\n\n${citation('2026-01-05', SECRET)}\n`);
    expect(read).not.toContain(SECRET);
  }, 180_000);

  test(`an edit that glues a public line onto a hidden inline paragraph is refused (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-inline-parent');
    let error: OperationError | undefined;
    try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha\n\n', new_text: 'public alpha ' }], undefined, undefined, undefined, new Set([HIDDEN])); }
    catch (e) { error = e as OperationError; }
    expect(error?.code).toBe('edit_protected_span');
  }, 120_000);

  test(`an edit that wraps a hidden bullet in a facts fence is refused and the page is unchanged (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-oracle-parent');
    let error: OperationError | undefined;
    try { applyPageEdits(snap.page, snap.tags, true, [{ old_text: 'public alpha', new_text: `public alpha\n\n${FACTS_FENCE_BEGIN}` }, { old_text: 'public beta', new_text: `${FACTS_FENCE_END}\n\npublic beta` }], undefined, undefined, undefined, new Set([HIDDEN])); }
    catch (e) { error = e as OperationError; }
    expect(error?.code).toBe('edit_protected_span');

    const slug = 'people/editpath-context-fence';
    const { refused, stored, read } = await refusedContextEdit(slug, [{ old_text: 'public alpha', new_text: `public alpha\n\n${FACTS_FENCE_BEGIN}` }, { old_text: 'public beta', new_text: `${FACTS_FENCE_END}\n\npublic beta` }], 'editpath-context-fence');
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('edit_protected_span');
    expect(refused.text).not.toContain(SECRET);
    expect(stored).toContain(`public alpha\n\n${citation('2026-01-05', SECRET)}\n`);
    expect(stored).not.toContain(FACTS_FENCE_BEGIN);
    expect(read).not.toContain(SECRET);
  }, 180_000);

  test(`an edit that opens a takes fence above a hidden bullet is refused and the page is unchanged (${kind})`, async () => {
    const slug = 'people/editpath-context-takes';
    const { refused, stored, read } = await refusedContextEdit(slug, [{ old_text: 'public alpha', new_text: `public alpha\n\n${TAKES_FENCE_BEGIN}` }], 'editpath-context-takes');
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe('edit_protected_span');
    expect(refused.text).not.toContain(SECRET);
    expect(stored).not.toContain(TAKES_FENCE_BEGIN);
    expect(read).not.toContain(SECRET);
  }, 180_000);

  test(`a section replace that opens a facts fence above a hidden bullet is refused (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-context-section');
    let error: OperationError | undefined;
    try { applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Notes', mode: 'replace', content: `notes one\n\n${FACTS_FENCE_BEGIN}` }, undefined, undefined, new Set([HIDDEN])); }
    catch (e) { error = e as OperationError; }
    // The finished body reads an unclosed fence as malformed, so a section edit cannot reach a hidden unit this way.
    expect(error?.code).toBe('edit_invalid');
    expect(`${error?.message} ${error?.suggestion} ${error?.detail}`).not.toContain(SECRET);
    // An ordinary replacement of the same section still publishes, with the hidden block untouched.
    const ok = applyPageSectionEdit(snap.page, snap.tags, true, { heading: 'Notes', mode: 'replace', content: 'notes rewritten' }, undefined, undefined, new Set([HIDDEN]));
    expect(ok.content).toContain('notes rewritten');
    expect(ok.content).toContain(`${citation('2026-05-02', SECRET)}\n  canary context continuation\n`);
  }, 120_000);

  test(`a guessed copy of a hidden block cannot stand in for it, and a right guess is refused like a wrong one (${kind})`, async () => {
    const snap = await snapshotOf(engine, 'people/editpath-oracle-parent');
    const codes: Array<string | undefined> = [];
    // Two ways to unmake the original unit: wrap it in a facts fence, or glue it onto new text on its line.
    const glueAndCopy = (copy: string) => [{ old_text: 'public alpha\n\n', new_text: `public alpha\n\n${copy}\n\nprefix ` }];
    for (const shape of [fenceAndCopy, glueAndCopy]) for (const copy of [HIDDEN_BLOCK, WRONG_BLOCK]) {
      let error: OperationError | undefined;
      try { applyPageEdits(snap.page, snap.tags, true, shape(copy), undefined, undefined, undefined, new Set([HIDDEN])); }
      catch (e) { error = e as OperationError; }
      codes.push(error?.code);
      expect(`${error?.message} ${error?.suggestion} ${error?.detail}`).not.toContain(SECRET);
    }
    expect(codes).toEqual(['edit_protected_span', 'edit_protected_span', 'edit_protected_span', 'edit_protected_span']);

    const outcomes: Array<{ error: unknown; text: string }> = [];
    for (const [slug, copy] of [['people/editpath-guess-right', HIDDEN_BLOCK], ['people/editpath-guess-wrong', WRONG_BLOCK]] as const) {
      const { refused, stored, read } = await refusedContextEdit(slug, fenceAndCopy(copy), slug.replace('people/', ''));
      expect(refused.isError).toBe(true);
      outcomes.push({ error: refused.body.error, text: refused.text.replaceAll(slug, '<slug>') });
      expect(stored).toContain(`public alpha\n\n${HIDDEN_BLOCK}\n\npublic beta`);
      expect(stored).not.toContain(FACTS_FENCE_BEGIN);
      expect(read).not.toContain(SECRET);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]!.error).toBe('edit_protected_span');
  }, 180_000);

  test(`a benign edit around a hidden bullet still publishes and keeps its bytes (${kind})`, async () => {
    const slug = 'people/editpath-context-benign';
    const page = await remote(engine, unlisted, 'get_page', { slug, include_content: true });
    const done = await remote(engine, unlisted, 'edit_page', {
      slug, expected_revision: (page.body as { revision: string }).revision, request_id: 'editpath-context-benign',
      edits: [{ old_text: 'public alpha\n\n', new_text: 'public alpha\n\nadded public line\n\n' }, { old_text: 'public beta', new_text: 'public beta\n\n- plain public bullet' }],
    });
    expect({ isError: done.isError, text: done.text }).toMatchObject({ isError: false });
    const stored = await local(engine, 'get_page', { slug, include_content: true });
    const content = (stored.body as { content: string }).content;
    expect(content).toContain(`added public line\n\n${citation('2026-01-05', SECRET)}\n  canary indented continuation line\n`);
    expect(content).toContain('- plain public bullet');
  }, 180_000);
}
