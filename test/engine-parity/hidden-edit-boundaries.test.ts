/**
 * edit_page's segment view around hidden citation bullets (a cited page the current reader cannot read):
 *
 * 1. the view a caller matches against is byte-equal to the visible body (filterSourceBlocks semantics), so the
 *    separator newline a hidden block absorbs never reaches the view — not at a section end, not before the
 *    <!-- timeline --> sentinel;
 * 2. an old_text may run across a zero-view hidden block (start in one editable piece, continue in the next)
 *    without refusing edit_protected_span, which would reveal that a hidden block exists and where; an old_text
 *    inside a hidden block still refuses like any unknown old_text (no existence oracle);
 * 3. `within` stays in stored-body bytes: positions at or inside a hidden block map to the boundary after it, so
 *    an edit range over visible text behaves identically whether or not hidden blocks exist elsewhere.
 *
 * The cross-boundary and byte-equality cases run end to end through dispatchToolCall as the member (seeding style
 * of test/extract-timeline-member-privacy.test.ts: a private cited page readable_by the owner only); the `within`
 * cases call applyPageEdits directly on the page the engine returns.
 */
import { expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Page } from '../../src/core/types.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { applyPageEdits, editableView, type EditWithin } from '../../src/core/persistence/page-edit.ts';
import { sourceBlocks } from '../../src/core/timeline-source-blocks.ts';
import { serializePageToMarkdown } from '../../src/core/markdown.ts';
import { createSource, parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'work';
const ALICE = 'alice-example';
const TOKEN = 'hidden-boundaries-token';
const SLUG = 'notes/tribune';
const HIDDEN_SRC = 'meetings/private-huddle';
const HIDDEN_SOURCES = new Set([HIDDEN_SRC]);

const SECRET = 'hidden huddle summary';
const TRUTH_SECRET = 'secret huddle truth';
const HIDDEN_BULLET = `- **2025-06-19** | ${HIDDEN_SRC} — ${SECRET}`;
const HIDDEN_DETAIL = '  hidden huddle detail';
const BULLET_BEFORE = '- **2025-06-18** | notes/open — public control';
const BULLET_AFTER = '- **2025-06-20** | notes/open — after control';
const TRUTH = `Public prose.\n- **2025-06-01** | ${HIDDEN_SRC} — ${TRUTH_SECRET}`;
const TIMELINE = [BULLET_BEFORE, HIDDEN_BULLET, HIDDEN_DETAIL, BULLET_AFTER].join('\n');
const TIMELINE_SEPARATOR = '\n\n<!-- timeline -->\n\n';

type MemberAuth = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

/** A member that can read the target page but not the cited one, bound to a legacy token (stale-credential-binding style). */
async function memberAuth(engine: BrainEngine): Promise<MemberAuth> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: TOKEN, scopes: ['read', 'write'], sourceGrant: [SOURCE], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: TOKEN, principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: SOURCE,
    allowedSources: [SOURCE], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as MemberAuth;
}

async function seed(engine: BrainEngine): Promise<void> {
  await createSource(engine, engine.kind as never, SOURCE);
  await engine.putPage(HIDDEN_SRC, { type: 'meeting', title: 'Private huddle', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never, { sourceId: SOURCE });
  await engine.putPage(SLUG, { type: 'note', title: 'Tribune', compiled_truth: TRUTH, timeline: TIMELINE,
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth: MemberAuth) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: SOURCE, takesHoldersAllowList: ['world'] });
  const chunks = out.content.map(c => c.text);
  return { isError: out.isError === true, text: chunks.join('\n'), json: chunks[0] ?? '' };
}

/** The read paths' visible body: sourceBlocks minus hidden sources, joined with single newlines (filterSourceBlocks' oracle). */
const visibleBody = (body: string): string =>
  sourceBlocks(body).filter(block => !HIDDEN_SOURCES.has(block.source)).map(block => block.text).join('\n');

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** edit_page's segment view must be byte-equal to the visible page's own serialization. */
function expectViewEqualsVisibleBody(page: Page, tags: string[]): string {
  const view = editableView(page, tags, true, undefined, HIDDEN_SOURCES);
  const expected = serializePageToMarkdown({ ...page, compiled_truth: visibleBody(page.compiled_truth ?? ''), timeline: visibleBody(page.timeline ?? '') }, tags);
  expect({ slug: page.slug, view }).toEqual({ slug: page.slug, view: expected });
  return view;
}

/** The typed refusal an applyPageEdits call ends on. */
function refusalOf(run: () => unknown): { code: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof OperationError) return { code: error.code };
    throw error;
  }
  throw new Error('expected applyPageEdits to refuse');
}

parityTest('the edit view of a page with hidden citation bullets is byte-equal to its visible body', {
  methods: ['putPage', 'getPage', 'getTags'],
}, async engine => {
  await seed(engine);
  const stored = (await engine.getPage(SLUG, {})) as Page;
  expect(stored).toBeTruthy();
  const tags = await engine.getTags(SLUG);
  // The stored page: a hidden bullet ends compiled_truth (sentinel follows) and another sits mid-timeline.
  const view = expectViewEqualsVisibleBody(stored, tags);
  expect(view).toContain('Public prose.');
  expect(view).toContain(BULLET_BEFORE);
  expect(view).not.toContain(SECRET);
  expect(view).not.toContain(TRUTH_SECRET);
  // A hidden bullet last in the timeline (the page ends on it) and hidden bullets first / doubled.
  expectViewEqualsVisibleBody({ ...stored, timeline: `${BULLET_BEFORE}\n${HIDDEN_BULLET}\n${HIDDEN_DETAIL}` }, tags);
  expectViewEqualsVisibleBody({ ...stored, timeline: `${HIDDEN_BULLET}\n${HIDDEN_DETAIL}\n${BULLET_AFTER}` }, tags);
  expectViewEqualsVisibleBody({ ...stored, timeline: `${BULLET_BEFORE}\n${HIDDEN_BULLET}\n${HIDDEN_DETAIL}\n${HIDDEN_BULLET}\n${HIDDEN_DETAIL}` }, tags);
  return { viewKeptVisibleEnds: view.endsWith(`${BULLET_AFTER}\n`), storedKeptHidden: (stored.timeline ?? '').includes(SECRET) };
});

parityTest('an edit whose old_text runs across a hidden citation bullet applies to the visible view', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const body = JSON.parse(read.json) as { revision: string; content: string };
  expect(body.content).not.toContain(SECRET);
  expect(body.content).not.toContain(TRUTH_SECRET);
  // The two visible bullets are adjacent lines in the member's view; the hidden bullet sits between them in storage.
  const out = await call(engine, 'edit_page', { slug: SLUG, source_id: SOURCE, expected_revision: body.revision,
    edits: [{ old_text: `${BULLET_BEFORE}\n${BULLET_AFTER}`, new_text: `${BULLET_BEFORE}\n- **2025-06-20** | notes/open2 — inserted between\n${BULLET_AFTER}` }] }, auth);
  expect({ isError: out.isError, text: out.text.slice(0, 400) }).toEqual({ isError: false, text: expect.any(String) });
  const stored = (await engine.getPage(SLUG, {})) as Page;
  // The hidden block's canonical text is re-inserted unchanged.
  expect(stored.timeline).toContain(`${HIDDEN_BULLET}\n${HIDDEN_DETAIL}`);
  expect(stored.timeline).toContain('inserted between');
  // The member's view after the edit shows the inserted bullet and still not the hidden one.
  const reread = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(reread.isError).toBe(false);
  const after = JSON.parse(reread.json) as { content: string };
  expect(after.content).toContain('inserted between');
  expect(after.content).not.toContain(SECRET);
  return { storedTimeline: (stored.timeline ?? '').includes(SECRET), viewInserted: after.content.includes('inserted between') };
});

parityTest('an edit across a hidden citation bullet that ends mid-line keeps the rest of that line and one copy of the block', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const body = JSON.parse(read.json) as { revision: string; content: string };
  // old_text starts inside the bullet before the hidden one and ends inside the bullet after it.
  const out = await call(engine, 'edit_page', { slug: SLUG, source_id: SOURCE, expected_revision: body.revision,
    edits: [{ old_text: 'public control\n- **2025-06-20** | notes/open', new_text: 'public edited\n- **2025-06-21** | notes/open' }] }, auth);
  expect({ isError: out.isError, text: out.text.slice(0, 400) }).toEqual({ isError: false, text: expect.any(String) });
  const stored = (await engine.getPage(SLUG, {})) as Page;
  const timeline = stored.timeline ?? '';
  const edited = ['- **2025-06-18** | notes/open — public edited', '- **2025-06-21** | notes/open — after control'];
  // The rest of the edited line stays whole, and the hidden block's text is stored once, unchanged, on its own lines.
  expect({ lines: timeline.split('\n').filter(Boolean), hiddenCopies: timeline.split(HIDDEN_BULLET).length - 1 })
    .toEqual({ lines: [...edited, HIDDEN_BULLET, HIDDEN_DETAIL], hiddenCopies: 1 });
  // The member's view after the edit is the text the member asked for.
  const reread = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(reread.isError).toBe(false);
  const after = JSON.parse(reread.json) as { content: string };
  expect(after.content).toContain(`${edited[0]}\n${edited[1]}`);
  expect(after.content).not.toContain(SECRET);
  return { lines: timeline.split('\n').filter(Boolean).length, hiddenCopies: timeline.split(HIDDEN_BULLET).length - 1 };
});

parityTest('old_text inside a hidden citation block refuses like an unknown old_text', {
  methods: ['putPage'],
}, async engine => {
  await seed(engine);
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug: SLUG, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const revision = (JSON.parse(read.json) as { revision: string }).revision;
  for (const hidden of [HIDDEN_BULLET, SECRET, TRUTH_SECRET, `${SECRET}\n${HIDDEN_DETAIL}`]) {
    const out = await call(engine, 'edit_page', { slug: SLUG, source_id: SOURCE, expected_revision: revision,
      edits: [{ old_text: hidden, new_text: 'x' }] }, auth);
    expect(out.isError).toBe(true);
    expect(out.text).toContain('edit_no_match');
    expect(out.text).not.toContain('edit_protected_span');
  }
  return { refused: 'edit_no_match' };
});

const SECTION_SLUG = 'notes/section-plan';
const SECTION_SECRET = 'zqsectionhiddenbullet';
const SECTION_HIDDEN = `- **2025-06-02** | ${HIDDEN_SRC} — ${SECTION_SECRET}\n  zqsectionhiddendetail`;

/**
 * C3-8: a section replace over a section that holds a citation bullet the member cannot see answers like the same
 * edit on a page without it (no protected_fence_in_section existence oracle), and the hidden block is kept once,
 * byte-exact, inside the replaced section. A real takes fence in a section still refuses (control).
 */
parityTest('a section replace over a hidden citation bullet applies and keeps the block in that section', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const truth = (plan: string) => `Intro.\n\n## Plan\n\nOld plan text.\n${plan}\n\n## Other\n\nOther text.`;
  await engine.putPage(SECTION_SLUG, { type: 'note', title: 'Section plan', compiled_truth: truth(SECTION_HIDDEN), timeline: '',
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
  await engine.putPage('notes/section-fenced', { type: 'note', title: 'Fenced', compiled_truth: truth('<!--- gbrain:takes:begin -->\n<!--- gbrain:takes:end -->'), timeline: '',
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
  const auth = await memberAuth(engine);
  const replace = async (slug: string) => {
    const read = await call(engine, 'get_page', { slug, include_content: true }, auth);
    const out = await call(engine, 'edit_page', { slug, source_id: SOURCE, expected_revision: (JSON.parse(read.json) as { revision: string }).revision,
      section: { heading: 'Plan', mode: 'replace', content: 'New plan text.' } }, auth);
    return { isError: out.isError, refusal: out.isError ? (/protected_fence_in_section|edit_[a-z_]+/.exec(out.text)?.[0] ?? out.text.slice(0, 200)) : null, leaks: out.text.includes(SECTION_SECRET) };
  };
  const answer = await replace(SECTION_SLUG);
  const stored = ((await engine.getPage(SECTION_SLUG, {})) as Page).compiled_truth ?? '';
  const view = JSON.parse((await call(engine, 'get_page', { slug: SECTION_SLUG, include_content: true }, auth)).json) as { content: string };
  const result = {
    answer,
    stored: { planKeepsHidden: /## Plan\n[^#]*zqsectionhiddenbullet[^#]*## Other/.test(stored), copies: stored.split(SECTION_HIDDEN).length - 1, oldGone: !stored.includes('Old plan text.'), other: stored.includes('Other text.') },
    view: { edited: view.content.includes('New plan text.'), secret: view.content.includes(SECTION_SECRET) },
    fenced: (await replace('notes/section-fenced')).refusal,
  };
  expect(result).toEqual({
    answer: { isError: false, refusal: null, leaks: false },
    stored: { planKeepsHidden: true, copies: 1, oldGone: true, other: true },
    view: { edited: true, secret: false },
    fenced: 'protected_fence_in_section',
  });
  return result;
});

/** neon MUST 5 (C3-8): the hidden bullet is the section's first line, right under its heading (no blank line between). */
parityTest('a section replace keeps a hidden citation bullet that sits on the line right after the heading', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  await seed(engine);
  const slug = 'notes/section-first-line';
  await engine.putPage(slug, { type: 'note', title: 'Section first line', compiled_truth: `Intro.\n\n## Plan\n${SECTION_HIDDEN}\nOld plan text.\n\n## Other\n\nOther text.`, timeline: '',
    frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
  const auth = await memberAuth(engine);
  const read = await call(engine, 'get_page', { slug, include_content: true }, auth);
  expect(read.isError).toBe(false);
  const out = await call(engine, 'edit_page', { slug, source_id: SOURCE, expected_revision: (JSON.parse(read.json) as { revision: string }).revision,
    section: { heading: 'Plan', mode: 'replace', content: 'New plan text.' } }, auth);
  const stored = ((await engine.getPage(slug, {})) as Page).compiled_truth ?? '';
  const view = JSON.parse((await call(engine, 'get_page', { slug, include_content: true }, auth)).json) as { content: string };
  const result = {
    answer: { isError: out.isError, leaks: out.text.includes(SECTION_SECRET) },
    stored: { planKeepsHidden: /## Plan\n[^#]*zqsectionhiddenbullet[^#]*## Other/.test(stored), copies: stored.split(SECTION_HIDDEN).length - 1, oldGone: !stored.includes('Old plan text.'), other: stored.includes('Other text.') },
    view: { edited: view.content.includes('New plan text.'), secret: view.content.includes(SECTION_SECRET) },
  };
  expect(result).toEqual({
    answer: { isError: false, leaks: false },
    stored: { planKeepsHidden: true, copies: 1, oldGone: true, other: true },
    view: { edited: true, secret: false },
  });
  return result;
});

parityTest('within ranges in stored bytes reach visible text across hidden citation blocks', {
  methods: ['putPage', 'getPage', 'getTags'],
}, async engine => {
  await seed(engine);
  const stored = (await engine.getPage(SLUG, {})) as Page;
  const tags = await engine.getTags(SLUG);
  // `within` is in stored-body bytes: truth bytes, then the timeline bytes, with no separator between (as get_page
  // edit_target returns them).
  const truth = stored.compiled_truth ?? '', timeline = stored.timeline ?? '';
  const at = (needle: string): number => {
    const inTruth = truth.indexOf(needle);
    return inTruth >= 0 ? bytes(truth.slice(0, inTruth)) : bytes(truth) + bytes(timeline.slice(0, timeline.indexOf(needle)));
  };
  // With the leading separator absorbed into each block, the hidden timeline block's canonical spans from the
  // newline before its bullet to the end of its detail line.
  const hiddenStart = at(HIDDEN_BULLET) - 1;
  const hiddenEnd = hiddenStart + bytes(`\n${HIDDEN_BULLET}\n${HIDDEN_DETAIL}`);
  expect(bytes(truth) + bytes(timeline)).toBe(hiddenEnd + bytes(`\n${BULLET_AFTER}`));
  const edit = { old_text: 'after control', new_text: 'after control v2' };
  const rangeEdit = (within: EditWithin) => applyPageEdits(stored, tags, true, [edit], within, undefined, undefined, HIDDEN_SOURCES);

  // A range over visible text after the hidden block: the edit behaves as if the block did not exist.
  const after = rangeEdit({ byte_start: hiddenStart, byte_end: bytes(truth) + bytes(timeline) });
  expect(after.after).toContain('after control v2');
  expect(after.after).not.toContain(SECRET);
  expect(after.content).toContain(`${HIDDEN_BULLET}\n${HIDDEN_DETAIL}`);
  // Touching the hidden block only at its boundary is accepted: the range ends where the block starts.
  const before = applyPageEdits(stored, tags, true, [{ old_text: 'public control', new_text: 'public control v2' }],
    { byte_start: at('Public prose.'), byte_end: hiddenStart }, undefined, undefined, HIDDEN_SOURCES);
  expect(before.after).toContain('public control v2');
  expect(before.after).not.toContain(SECRET);
  // A range that cannot hold the match still refuses like an out-of-range edit, not with a hidden-text error.
  expect(refusalOf(() => rangeEdit({ byte_start: at('Public prose.'), byte_end: hiddenStart }))).toEqual({ code: 'edit_no_match' });
  // The same edit on the visible-only page (no hidden blocks anywhere) behaves identically.
  const bare = { ...stored, compiled_truth: visibleBody(stored.compiled_truth ?? ''), timeline: visibleBody(stored.timeline ?? '') };
  const bareRaw = `${bare.compiled_truth}${TIMELINE_SEPARATOR}${bare.timeline}`;
  const bareAfter = applyPageEdits(bare, tags, true, [edit],
    { byte_start: bytes(bareRaw.slice(0, bareRaw.indexOf(BULLET_AFTER))) - 1, byte_end: bytes(bareRaw) });
  expect(bareAfter.after).toBe(after.after);
  // A cross-boundary match inside a range that covers the whole timeline.
  const cross = applyPageEdits(stored, tags, true, [{ old_text: `${BULLET_BEFORE}\n${BULLET_AFTER}`, new_text: `${BULLET_BEFORE}\n${BULLET_AFTER}\n- **2025-06-21** | notes/open — day after` }],
    { byte_start: at(BULLET_BEFORE), byte_end: bytes(truth) + bytes(timeline) }, undefined, undefined, HIDDEN_SOURCES);
  expect(cross.after).toContain('day after');
  expect(cross.content).toContain(`${HIDDEN_BULLET}\n${HIDDEN_DETAIL}`);
  // No existence oracle in refusals either: an old_text inside a hidden block is an unknown old_text.
  expect(refusalOf(() => applyPageEdits(stored, tags, true, [{ old_text: SECRET, new_text: 'x' }], { byte_start: 0, byte_end: bytes(truth) + bytes(timeline) }, undefined, undefined, HIDDEN_SOURCES)))
    .toEqual({ code: 'edit_no_match' });
  return { afterKeptHidden: after.content.includes(SECRET), crossKeptHidden: cross.content.includes(SECRET) };
});
