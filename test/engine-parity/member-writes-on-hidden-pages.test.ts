/**
 * BrainEngine parity — a member's write onto a page it cannot read, through `gbrain serve --http` (every write tool that
 * names a page and checks, before it writes, whether that page exists, and the household tools that do the same lookup
 * themselves: household_add by the slug its title makes and by the subject page it names, household_mark).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member's key (a member that is not the brain owner) calls each write tool on the owner's private page
 *    and on a slug that has no page. The call on the private page is refused and changes nothing: the page text, its
 *    tags, timeline, links, raw data, ontology and takes are as they were, and no page appears. The refusal is the one
 *    PGLite gives, in full (code, message and suggestion), and shows nothing the page holds anywhere in the reply. The
 *    case also states, per tool, whether the private page and the missing slug get the same reply (`alike`), so a change
 *    that makes a private page answer differently from today fails the case. Every engine arm gives the same answers.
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
import { MEMBER_KEY_SERVED_STOP, parityArms } from './harness.ts';
import { FIXTURE_MEMBER } from './bound-key.ts';
import { addGroup } from '../../src/core/access/members.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { startServeHttp } from '../helpers/live-mcp-servers.ts';
import { HIDDEN, OPEN, MISSING, SECRET_TEXT, put, memberKey, rawCall, held, normalized, expectPublicNotFound, type Reply } from './member-hidden-fixture.ts';

const { parityTest } = parityArms(testBackends());

const untouched = async (engine: BrainEngine): Promise<void> => {
  expect((await engine.getPage(HIDDEN))?.compiled_truth).toBe(SECRET_TEXT);
  expect((await engine.getOntology(HIDDEN, { asof: '2031-01-01' })).length).toBe(0);
};

/** The revision a page read returns: the owner's real one for the private page (a member that knew it still may not write), a fresh valid one for a slug with no page. */
const revisionOf = async (engine: BrainEngine, page: string): Promise<string> => (page === HIDDEN ? (await engine.readPageSnapshot(HIDDEN))?.revision : undefined) ?? randomUUID();

/**
 * What a private page answers with: `public` is the one "Page not found." refusal; `write_source` is the refusal of the
 * tools that look the page up in the source they write to (named for the slug, never for what the page holds).
 */
type Answer = 'public' | 'write_source' | 'noop';

/** Each write tool, called on a page by slug. `page` is the slug the call names; `revision` is the page's revision as a read returns it. */
const TOOLS: Array<{ name: string; tool: string; answer: Answer; alike: boolean; args: (page: string, revision: string) => Record<string, unknown> }> = [
  { name: 'ontology_propose', tool: 'ontology_propose', answer: 'public', alike: false, args: page => ({ entity: page, dimension: 'role', value: 'founder', visibility: 'world' }) },
  { name: 'put_page over the page', tool: 'put_page', answer: 'public', alike: false, args: page => ({ slug: page, request_id: randomUUID(), content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'put_page over the page with a revision', tool: 'put_page', answer: 'public', alike: false, args: (page, revision) => ({ slug: page, request_id: randomUUID(), expected_revision: revision, content: `---\ntype: person\ntitle: ${page}\n---\n\nOverwritten by a member.\n` }) },
  { name: 'add_link from the page', tool: 'add_link', answer: 'write_source', alike: true, args: page => ({ from: page, to: OPEN, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'add_link to the page', tool: 'add_link', answer: 'write_source', alike: true, args: page => ({ from: OPEN, to: page, link_type: 'mentions', request_id: randomUUID() }) },
  { name: 'remove_link from the page', tool: 'remove_link', answer: 'noop', alike: true, args: page => ({ from: page, to: OPEN, request_id: randomUUID() }) },
  { name: 'remove_link to the page', tool: 'remove_link', answer: 'noop', alike: true, args: page => ({ from: OPEN, to: page, request_id: randomUUID() }) },
  { name: 'add_timeline_entry', tool: 'add_timeline_entry', answer: 'write_source', alike: true, args: page => ({ slug: page, date: '2026-01-02', summary: 'A member note', request_id: randomUUID() }) },
  { name: 'put_raw_data', tool: 'put_raw_data', answer: 'write_source', alike: true, args: page => ({ slug: page, source: 'crustdata', data: { note: 'member' } }) },
  { name: 'add_tag', tool: 'add_tag', answer: 'public', alike: false, args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'remove_tag', tool: 'remove_tag', answer: 'public', alike: false, args: page => ({ slug: page, tag: 'member-tag' }) },
  { name: 'append_page', tool: 'append_page', answer: 'public', alike: false, args: page => ({ slug: page, text: 'Appended by a member.', request_id: randomUUID() }) },
  { name: 'edit_page', tool: 'edit_page', answer: 'public', alike: false, args: (page, revision) => ({ slug: page, expected_revision: revision, edits: [{ old_text: 'About', new_text: 'Edited' }], request_id: randomUUID() }) },
  { name: 'delete_page', tool: 'delete_page', answer: 'public', alike: false, args: page => ({ slug: page, force: true, request_id: randomUUID() }) },
  { name: 'restore_page', tool: 'restore_page', answer: 'public', alike: false, args: page => ({ slug: page, request_id: randomUUID() }) },
  { name: 'takes_add', tool: 'takes_add', answer: 'public', alike: false, args: page => ({ slug: page, claim: 'A member take', kind: 'take', holder: 'world', weight: 0.5, request_id: randomUUID() }) },
];

/** What a refusal may say about the private page: its slug at most (as it does for a missing one); never what it holds. */
function expectAnswer(answer: Answer, reply: Reply): void {
  if (answer === 'noop') { expect(reply.ok).toBe(true); expect(normalized(reply.text, [HIDDEN])).toBe('{"status":"ok","removed":0}'); return; }
  if (answer === 'public') { expectPublicNotFound(reply); return; }
  expect(reply.ok).toBe(false);
  expect(reply.code).toBe('page_not_found');
  expect(reply.message).toMatch(/^[a-z_]+ (from |to )?page "[^"]+" was not found in writable source "default"\.$/);
}

describe('a member\'s write tools on a private page', () => {
  for (const { name, tool, args, answer, alike } of TOOLS) {
    parityTest(`${name} on a private page the member cannot read ${answer === 'noop' ? 'removes nothing, as for a missing page,' : 'is refused'} and changes nothing`, {
      rustMultiuserStop: MEMBER_KEY_SERVED_STOP(untouched), methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity', 'readPageSnapshot', 'addLink'], timeout: 120_000,
    }, async (engine) => {
      await put(engine, HIDDEN, { visibility: 'private' });
      await put(engine, OPEN);
      // The owner's own edges between the two pages, so a remove_link that reached them would remove something.
      await engine.addLink(OPEN, HIDDEN, '', 'mentions');
      await engine.addLink(HIDDEN, OPEN, '', 'mentions');
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const before = await held(engine);
        const onHidden = await rawCall(live.base, tool, args(HIDDEN, await revisionOf(engine, HIDDEN)));
        const after = await held(engine);
        // Not vacuous: the same call on a slug with no page is judged on the same arm, and the owner's page text is intact.
        const onMissing = await rawCall(live.base, tool, args(MISSING, await revisionOf(engine, MISSING)));
        expectAnswer(answer, onHidden);
        expect(onHidden.text).not.toContain(SECRET_TEXT);
        expect(after).toEqual(before);
        expect((after as { page: { text: string } }).page.text).toBe(SECRET_TEXT);
        const seen = normalized(onHidden.text, [HIDDEN]);
        const same = seen === normalized(onMissing.text, [MISSING]);
        expect(same).toBe(alike);
        return { tool: name, hidden: seen, onMissingRefused: !onMissing.ok, alike: same };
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
      methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'], timeout: 120_000,
    }, async (engine) => {
      await put(engine, HIDDEN, { visibility: 'private' });
      await engine.putPage(HOUSEHOLD_SLUG, { type: 'person' as never, title: 'Water example', compiled_truth: HOUSEHOLD_SECRET, timeline: '', frontmatter: { visibility: 'private' } });
      await memberKey(engine);
      // A member in the household group is a reader of the bill the call places, so the call reaches its subject lookup.
      if (inHouseholdGroup) await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const before = [await held(engine, HIDDEN), await held(engine, HOUSEHOLD_SLUG)];
        const onHidden = await rawCall(live.base, tool, args);
        const after = [await held(engine, HIDDEN), await held(engine, HOUSEHOLD_SLUG)];
        expect(onHidden.ok).toBe(false);
        expect(onHidden.code).toBe('page_not_found');
        expect(onHidden.text).not.toContain(SECRET_TEXT);
        expect(onHidden.text).not.toContain(HOUSEHOLD_SECRET);
        expect(after).toEqual(before);
        return { tool: name, hidden: normalized(onHidden.text, [HIDDEN, HOUSEHOLD_SLUG]) };
      } finally {
        await live.close();
      }
    });
  }
});
