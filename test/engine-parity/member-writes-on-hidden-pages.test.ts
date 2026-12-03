/**
 * BrainEngine parity — a member's write onto a page it cannot read, through `gbrain serve --http` (every write tool that
 * names a page and checks, before it writes, whether that page exists, and the household tools that do the same lookup
 * themselves: household_add by the slug its title makes and by the subject page it names, household_mark).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member's key (a member that is not the brain owner) calls each write tool on the owner's private page
 *    and on a slug that has no page. The call on the private page is refused and changes nothing: the page text, its
 *    tags, timeline, links, raw data, ontology and takes are as they were, and no page appears. The refusal is the one
 *    PGLite gives; the case also records, per tool, whether the private page and the missing slug are refused alike
 *    (`alike`), so a change that makes a private page answer differently from today shows up as a parity failure.
 *    Every engine arm gives the same answers.
 *  - Regression: on a Rust brain the in-process read that a write tool runs before it writes (does this page exist?)
 *    went through the member's privacy filter, so a private page read as "no page": a tool that may create the page
 *    (ontology_propose) wrote onto it. A write that checks existence must refuse a hidden page, not take it for a create.
 *  - Why existing coverage misses it: the member-read tests (rust-host-member-reads) only read; the write parity cases
 *    use a readable page or the owner's key.
 *  - Seam: none. Pages and keys are written through typed members; each call goes through the real bearer check and
 *    the tool dispatch.
 */
import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MEMBER_KEY_SERVED_STOP, parityArms, stopOnMemberKeyRefusal } from './harness.ts';
import { bindKey, FIXTURE_MEMBER } from './bound-key.ts';
import { addGroup } from '../../src/core/access/members.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { callTool, startServeHttp } from '../helpers/live-mcp-servers.ts';
import { hashToken } from '../../src/core/utils.ts';

const { parityTest } = parityArms(testBackends());

const HIDDEN = 'people/jo-example';
const OPEN = 'people/ann-example';
const MISSING = 'people/nobody-example';
const KEY = 'tok-hidden-writer';
const SECRET_TEXT = 'Jo Example private ledger text';

const put = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}) =>
  engine.putPage(slug, { type: 'person' as never, title: slug, compiled_truth: slug === HIDDEN ? SECRET_TEXT : `About ${slug}.`, timeline: '', frontmatter });

async function memberKey(engine: BrainEngine): Promise<void> {
  await engine.insertAccessToken({
    name: `writer-${KEY}`, token_hash: hashToken(KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
    source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
  } as never);
  // A member that is not the owner, on every arm (the owner's key reads private pages).
  await bindKey(engine, { token: `writer-${KEY}` }, 'member');
}

type Reply = { ok: true; answer: string } | { ok: false; code: string };

/** One tools/call as the caller sees it: success, or the refusal's code and message. */
async function call(base: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  const result = await callTool(base, KEY, tool, { ...args, _meta: { hot_memory: 'off' } });
  const text = result.content[0]?.text ?? '';
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* plain text */ }
  if (result.isError) stopOnMemberKeyRefusal(text); // the served front refuses a member's key by design: the case stops here on the served arm
  if (result.isError) return { ok: false, code: String(body?.code ?? body?.error?.code ?? body?.error ?? text).slice(0, 120) };
  return { ok: true, answer: JSON.stringify({ status: body?.status, removed: body?.removed }) };
}

/** Everything a write tool could change on or around the hidden page. */
async function held(engine: BrainEngine, slug = HIDDEN): Promise<unknown> {
  const page = await engine.getPage(slug, { includeDeleted: true });
  return {
    page: page && { text: page.compiled_truth, timeline: page.timeline, frontmatter: page.frontmatter, deleted: page.deleted_at ?? null, updated: String(page.updated_at) },
    tags: await engine.getTags(slug),
    links: (await engine.getLinks(slug)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    backlinks: (await engine.getBacklinks(slug)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    openLinks: (await engine.getLinks(OPEN)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    raw: await engine.getRawData(slug),
    ontology: await engine.getOntology(slug, { asof: '2031-01-01' }),
    takes: await engine.listTakes({ page_slug: slug } as never),
    slugs: [...(await engine.getAllSlugs())].sort(),
  };
}

const untouched = async (engine: BrainEngine): Promise<void> => {
  expect((await engine.getPage(HIDDEN))?.compiled_truth).toBe(SECRET_TEXT);
  expect((await engine.getOntology(HIDDEN, { asof: '2031-01-01' })).length).toBe(0);
};

/** Each write tool, called on a page by slug. `page` is the slug the call names. */
const TOOLS: Array<{ name: string; tool: string; noop?: boolean; args: (page: string) => Record<string, unknown> }> = [
  { name: 'ontology_propose', tool: 'ontology_propose', args: page => ({ entity: page, dimension: 'role', value: 'founder', visibility: 'world' }) },
  { name: 'put_page over the page', tool: 'put_page', args: page => ({ slug: page, request_id: randomUUID(), content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'put_page over the page with a revision', tool: 'put_page', args: page => ({ slug: page, request_id: randomUUID(), expected_revision: 'stale', content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'add_link from the page', tool: 'add_link', args: page => ({ from: page, to: OPEN, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'add_link to the page', tool: 'add_link', args: page => ({ from: OPEN, to: page, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'remove_link from the page', tool: 'remove_link', noop: true, args: page => ({ from: page, to: OPEN, request_id: randomUUID() }) },
  { name: 'add_timeline_entry', tool: 'add_timeline_entry', args: page => ({ slug: page, date: '2026-01-02', summary: 'A member note', request_id: randomUUID() }) },
  { name: 'put_raw_data', tool: 'put_raw_data', args: page => ({ slug: page, source: 'crustdata', data: { note: 'member' } }) },
  { name: 'add_tag', tool: 'add_tag', args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'remove_tag', tool: 'remove_tag', args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'append_page', tool: 'append_page', args: page => ({ slug: page, text: 'Appended by a member.', request_id: randomUUID() }) },
  { name: 'edit_page', tool: 'edit_page', args: page => ({ slug: page, expected_revision: 'stale', edits: [{ old_text: 'About', new_text: 'Edited' }], request_id: randomUUID() }) },
  { name: 'delete_page', tool: 'delete_page', args: page => ({ slug: page, force: true, request_id: randomUUID() }) },
  { name: 'restore_page', tool: 'restore_page', args: page => ({ slug: page, request_id: randomUUID() }) },
  { name: 'takes_add', tool: 'takes_add', args: page => ({ slug: page, claim: 'A member take', kind: 'take', holder: 'world', weight: 0.5, request_id: randomUUID() }) },
];

describe('a member\'s write tools on a private page', () => {
  for (const { name, tool, args, noop } of TOOLS) {
    parityTest(`${name} on a private page the member cannot read ${noop ? 'removes nothing, as for a missing page,' : 'is refused'} and changes nothing`, {
      rustMultiuserStop: MEMBER_KEY_SERVED_STOP(untouched),
      methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs'], timeout: 120_000,
    }, async (engine) => {
      await put(engine, HIDDEN, { visibility: 'private' });
      await put(engine, OPEN);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const before = await held(engine);
        const onHidden = await call(live.base, tool, args(HIDDEN));
        const after = await held(engine);
        // Not vacuous: the same call on a slug with no page is judged on the same arm, and the owner's page text is intact.
        const onMissing = await call(live.base, tool, args(MISSING));
        // remove_link answers a hidden page as it answers a missing one: success with nothing removed.
        if (noop) expect(onHidden).toEqual({ ok: true, answer: JSON.stringify({ status: 'ok', removed: 0 }) });
        else expect(onHidden.ok).toBe(false);
        expect(after).toEqual(before);
        expect((after as { page: { text: string } }).page.text).toBe(SECRET_TEXT);
        return { tool: name, onHidden, onMissingRefused: !onMissing.ok, alike: JSON.stringify(onHidden) === JSON.stringify(onMissing) };
      } finally {
        await live.close();
      }
    });
  }
});

/** The household record page `household_add` names from a title (kind bill, no slug): the slug a member's call would write. */
const HOUSEHOLD_SLUG = 'household/money/bill/water-example';
const HOUSEHOLD_SECRET = 'Water example private ledger text';

/** The household tools a member can call that look a page up before they write. */
const HOUSEHOLD: Array<{ name: string; tool: string; noop?: boolean; args: Record<string, unknown>; page: string; inHouseholdGroup?: boolean }> = [
  // household_add names its record's slug from the title: a hidden page already at that slug is a collision to refuse, not a create.
  { name: 'household_add onto a private page at its slug', tool: 'household_add', page: HOUSEHOLD_SLUG, args: { kind: 'bill', title: 'Water example', due: '2026-12-10', request_id: randomUUID() } },
  // household_add about a subject page: a private subject page is not one the member can name.
  { name: 'household_add about a private subject page', tool: 'household_add', page: HIDDEN, inHouseholdGroup: true, args: { kind: 'bill', title: 'Other example', due: '2026-12-10', about: [HIDDEN], about_role: 'adult', request_id: randomUUID() } },
  { name: 'household_mark on a private household record', tool: 'household_mark', page: HOUSEHOLD_SLUG, args: { slug: HOUSEHOLD_SLUG, event: 'paid', request_id: randomUUID() } },
];

describe('a member\'s household tools on a private page', () => {
  for (const { name, tool, args, page, inHouseholdGroup } of HOUSEHOLD) {
    parityTest(`${name} the member cannot read is refused and changes nothing`, {
      rustMultiuserStop: MEMBER_KEY_SERVED_STOP(async engine => {
        expect((await engine.getPage(page))?.compiled_truth).toBe(page === HIDDEN ? SECRET_TEXT : HOUSEHOLD_SECRET);
      }),
      methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs'], timeout: 120_000,
    }, async (engine) => {
      await put(engine, HIDDEN, { visibility: 'private' });
      await engine.putPage(HOUSEHOLD_SLUG, { type: 'person' as never, title: 'Water example', compiled_truth: HOUSEHOLD_SECRET, timeline: '', frontmatter: { visibility: 'private' } });
      await memberKey(engine);
      // A member in the household group is a reader of the bill the call places, so the call reaches its subject lookup.
      if (inHouseholdGroup) await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const before = [await held(engine, HIDDEN), await held(engine, HOUSEHOLD_SLUG)];
        const onHidden = await call(live.base, tool, args);
        const after = [await held(engine, HIDDEN), await held(engine, HOUSEHOLD_SLUG)];
        expect(onHidden.ok).toBe(false);
        expect(after).toEqual(before);
        return { tool: name, onHidden };
      } finally {
        await live.close();
      }
    });
  }
});
