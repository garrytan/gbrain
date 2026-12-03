/**
 * BrainEngine parity — a member's entity-extraction and household calls that name a private page the member cannot
 * read, through `gbrain serve --http`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member's key (a member that is not the brain owner) calls the tools below with the owner's private page
 *    named in the text or the subjects. The call answers exactly as it does on PGLite and changes nothing on that page:
 *    no stub or rewrite of it. A record about a private child is placed as a child's.
 *  - Regression: on a Rust brain a member's read of a page it cannot see answers "no page", so a tool that wrote when
 *    the read came back empty (extract_entities creating a stub over the private person) or that classified a subject
 *    from the read (household_add placing a record about a private child) acted on an absent page that was there.
 *  - Why existing coverage misses it: member-writes-on-hidden-pages.test.ts drives the write tools named by slug; these
 *    are the tools that find their page by name or by subject.
 *  - Seam: pages and keys are written through typed members; every call goes through the real bearer check and the tool
 *    dispatch.
 */
import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MEMBER_KEY_SERVED_STOP, parityArms } from './harness.ts';
import { FIXTURE_MEMBER } from './bound-key.ts';
import { addGroup } from '../../src/core/access/members.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { startServeHttp } from '../helpers/live-mcp-servers.ts';
import { HIDDEN, MISSING, OPEN, SECRET_TEXT, put, memberKey, rawCall, held } from './member-hidden-fixture.ts';

const { parityTest } = parityArms(testBackends());

const METHODS = ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'] as const;
const noEffect = async (engine: import('../../src/core/engine.ts').BrainEngine) => { expect((await engine.getPage(HIDDEN))?.compiled_truth).toBe(SECRET_TEXT); };

describe('a member\'s calls that find a private page by name or by subject', () => {
  parityTest('extract_entities naming a private person the member cannot read skips it and writes nothing', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(noEffect), methods: [...METHODS], timeout: 120_000,
  }, async (engine) => {
    await put(engine, HIDDEN, { visibility: 'private' }, { title: 'Jo Example' });
    await put(engine, OPEN);
    await memberKey(engine);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = await held(engine);
      const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Jo Example went well.', source_slug: OPEN });
      const after = await held(engine);
      expect(reply.text).not.toContain(SECRET_TEXT);
      expect(after).toEqual(before);
      expect((after as { page: { text: string } }).page.text).toBe(SECRET_TEXT);
      const entities = (reply.body?.entities ?? []).map((e: any) => ({ slug: e.slug, action: e.action, skipped: e.skipped_reason ?? null }));
      return { ok: reply.ok, entities };
    } finally { await live.close(); }
  });

  parityTest('household_add about a private child subject, with no about_role, places the record as PGLite does', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: [...METHODS], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/kid-example';
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Kid Example' });
    await memberKey(engine);
    await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = await held(engine, CHILD);
      const reply = await rawCall(live.base, 'household_add', { kind: 'bill', title: 'Water example', due: '2026-12-10', about: [CHILD], request_id: randomUUID() });
      expect(((await held(engine, CHILD)) as { page: unknown }).page).toEqual((before as { page: unknown }).page);
      expect(reply.ok).toBe(true);
      expect(reply.body?.slug).toBe('household/kids/bill/water-example');
      const placed = await engine.getPage(reply.body!.slug as string);
      expect(placed?.frontmatter?.household_audience).toBe('adults');
      return { ok: reply.ok, slug: reply.body?.slug ?? null, audience: reply.body?.audience ?? null, basis: reply.body?.placement_basis ?? null, code: reply.code };
    } finally { await live.close(); }
  });

  // A deleted subject classifies nothing: a record about it stays with the adults, the way a record about a missing page does.
  parityTest('household_add about deleted subject pages, with no about_role, places each record as a record about a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: [...METHODS, 'softDeletePage'], timeout: 120_000,
  }, async (engine) => {
    const ADULT = 'people/adult-example';
    const CHILD = 'people/kid-example';
    await put(engine, ADULT, { household_role: 'adult' }, { title: 'Adult Example' });
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Kid Example' });
    await engine.softDeletePage(ADULT);
    await engine.softDeletePage(CHILD);
    await memberKey(engine);
    await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = await held(engine, ADULT);
      const placements = [];
      for (const [subject, title] of [[ADULT, 'Soap example'], [CHILD, 'Crayons example'], [MISSING, 'Tape example']] as const) {
        const reply = await rawCall(live.base, 'household_add', { kind: 'supply', title, cadence: '30d', about: [subject], request_id: randomUUID() });
        expect({ subject, ok: reply.ok, code: reply.code, message: reply.message }).toMatchObject({ subject, ok: true });
        expect(reply.body?.audience).toBe('adults');
        expect(reply.body?.placement_basis).toBe('unclassified_subject');
        placements.push({ slug: reply.body?.slug ?? null, audience: reply.body?.audience ?? null, basis: reply.body?.placement_basis ?? null });
      }
      expect(((await held(engine, ADULT)) as { page: unknown }).page).toEqual((before as { page: unknown }).page);
      return placements;
    } finally { await live.close(); }
  });
});
