/**
 * BrainEngine parity — a member's entity-extraction and household calls that name a private page the member cannot
 * read, through `gbrain serve --http`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member's key (a member that is not the brain owner) calls the tools below with the owner's private page
 *    named in the text or the subjects. The call answers exactly as it does on PGLite and changes nothing on that page:
 *    no stub or rewrite of it. A record about a subject page the member cannot read is placed as a record about a
 *    missing page (adults only, the kind's own folder), so its placement says nothing about the hidden page.
 *  - Regression: on a Rust brain a member's read of a page it cannot see answers "no page", so a tool that wrote when
 *    the read came back empty (extract_entities creating a stub over the private person) or that classified a subject
 *    from the read (household_add placing a record about a private child) acted on an absent page that was there; and a placement read
 *    from the hidden page's stored role told the member that page existed and what role it had.
 *  - Why existing coverage misses it: member-writes-on-hidden-pages.test.ts drives the write tools named by slug; these
 *    are the tools that find their page by name or by subject.
 *  - Seam: pages and keys are written through typed members; every call goes through the real bearer check and the tool
 *    dispatch.
 */
import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MEMBER_KEY_SERVED_STOP, MultiuserStopError, parityArms, rustArmMultiuser } from './harness.ts';
import { FIXTURE_MEMBER, FIXTURE_OWNER, bindKey } from './bound-key.ts';
import { addGroup, bindCredential, legacyTokenByName } from '../../src/core/access/members.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { callTool, startServeHttp } from '../helpers/live-mcp-servers.ts';
import { hashToken } from '../../src/core/utils.ts';
import { HIDDEN, MISSING, OPEN, SECRET_TEXT, put, memberKey, rawCall, held, normalized } from './member-hidden-fixture.ts';

const { parityTest } = parityArms(testBackends());

const METHODS = ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'] as const;
/** A multi-user session's refusal of a request that names an audience (src/mcp/session-dispatch.ts), by design: such a session runs each call as its own key's member. */
const AUDIENCE_HEADER_STOP = { code: 'permission_denied', owner: 'multi-user sessions: audience headers',
  message: "A multi-user session on this brain runs each call as its own key's member only, so a request that names another person, audience, guest or room is refused.", due: '2026-12-31' };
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

  // A subject page the member cannot read classifies nothing for it, whatever role the page stores: the record goes to
  // the adults in the kind's own folder, exactly as a record about a missing page does, so the placement says nothing
  // about the hidden page.
  parityTest('household_add about subject pages the member cannot read, with no about_role, places each record as a record about a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: [...METHODS], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/kid-example';
    const ADULT = 'people/adult-example';
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Kid Example' });
    await put(engine, ADULT, { visibility: 'private', household_role: 'adult' }, { title: 'Adult Example' });
    await memberKey(engine);
    await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = [await held(engine, CHILD), await held(engine, ADULT)];
      const placements = [];
      for (const [subject, tail] of [[CHILD, 'crayons-example'], [ADULT, 'soap-example'], [MISSING, 'tape-example']] as const) {
        const reply = await rawCall(live.base, 'household_add', { kind: 'supply', title: tail, cadence: '30d', about: [subject], request_id: randomUUID() });
        expect({ subject, ok: reply.ok, code: reply.code, message: reply.message }).toMatchObject({ subject, ok: true });
        expect({ subject, slug: reply.body?.slug, audience: reply.body?.audience, basis: reply.body?.placement_basis })
          .toEqual({ subject, slug: `household/supplies/${tail}`, audience: 'adults', basis: 'unclassified_subject' });
        const placed = await engine.getPage(reply.body!.slug as string);
        expect(placed?.frontmatter?.household_audience).toBe('adults');
        placements.push({ slug: reply.body?.slug ?? null, audience: reply.body?.audience ?? null, basis: reply.body?.placement_basis ?? null,
          readers: placed?.frontmatter?.readable_by ?? null });
      }
      expect(placements.map(p => p.readers)).toEqual([placements[2]!.readers, placements[2]!.readers, placements[2]!.readers]);
      expect([(await held(engine, CHILD) as { page: unknown }).page, (await held(engine, ADULT) as { page: unknown }).page])
        .toEqual(before.map(b => (b as { page: unknown }).page));
      return placements;
    } finally { await live.close(); }
  });

  // A helper (not an adult) gets the same answer for a hidden adult subject as for a missing one: no shared record about
  // a page it cannot read.
  parityTest('household_add by a helper about an adult subject page it cannot read answers as about a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: [...METHODS], timeout: 120_000,
  }, async (engine) => {
    const ADULT = 'people/adult-example';
    await put(engine, ADULT, { visibility: 'private', household_role: 'adult' }, { title: 'Adult Example' });
    await memberKey(engine);
    await addGroup(engine, 'household-helpers', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = await held(engine, ADULT);
      const replies = [];
      for (const [subject, tail] of [[ADULT, 'soap-example'], [MISSING, 'tape-example']] as const) {
        const reply = await rawCall(live.base, 'household_add', { kind: 'supply', title: tail, cadence: '30d', about: [subject], request_id: randomUUID() });
        replies.push({ ok: reply.ok, code: reply.code, text: normalized(reply.text, [subject, tail]) });
      }
      expect(replies[0]).toEqual(replies[1]!);
      expect(((await held(engine, ADULT)) as { page: unknown }).page).toEqual((before as { page: unknown }).page);
      return replies;
    } finally { await live.close(); }
  });

  // A record the member filed about a hidden subject stays the member's to mark: the mark answers as it does for a record
  // about a missing page, and moves no record because of the page the member cannot read.
  parityTest('household_mark on a record the member filed about a subject page it cannot read answers as for a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const ADULT = 'people/adult-example';
    await put(engine, ADULT, { visibility: 'private', household_role: 'adult' }, { title: 'Adult Example' });
    await memberKey(engine);
    await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const marks = [];
      for (const [subject, tail] of [[ADULT, 'soap-example'], [MISSING, 'tape-example']] as const) {
        const added = await rawCall(live.base, 'household_add', { kind: 'supply', title: tail, cadence: '30d', about: [subject], request_id: randomUUID() });
        expect({ subject, ok: added.ok, code: added.code }).toEqual({ subject, ok: true, code: '' });
        const slug = added.body!.slug as string;
        const before = await engine.getPage(slug);
        const reply = await rawCall(live.base, 'household_mark', { slug, event: 'bought' });
        const after = await engine.getPage(slug);
        expect({ subject, audience: after?.frontmatter?.household_audience, readers: after?.frontmatter?.readable_by })
          .toEqual({ subject, audience: before?.frontmatter?.household_audience, readers: before?.frontmatter?.readable_by });
        marks.push({ ok: reply.ok, code: reply.code, text: normalized(reply.text, [subject, slug, tail]).replace(/\d{4}-\d\d-\d\d/g, '<day>') });
      }
      expect(marks[0]).toEqual(marks[1]!);
      expect(marks[0]!.ok).toBe(true);
      return marks;
    } finally { await live.close(); }
  });

  // A team record the member filed about a child page it cannot read went to the team, as for a missing page; a mark on it
  // answers as for the missing-page twin and keeps the team's readers.
  parityTest('household_mark on a team record the member filed about a child page it cannot read answers as for a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/child-example';
    const TEAM = 'team-a-example';
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Child Example' });
    await memberKey(engine);
    await addGroup(engine, TEAM, [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const marks = [];
      for (const [subject, tail] of [[CHILD, 'tickets-example'], [MISSING, 'jerseys-example']] as const) {
        const added = await rawCall(live.base, 'household_add', { kind: 'deadline', title: tail, due: '2027-01-15', team: TEAM, about: [subject], request_id: randomUUID() });
        expect({ subject, ok: added.ok, code: added.code, audience: added.body?.audience }).toEqual({ subject, ok: true, code: '', audience: 'team' });
        const slug = added.body!.slug as string;
        const before = await engine.getPage(slug);
        const reply = await rawCall(live.base, 'household_mark', { slug, event: 'done' });
        const after = await engine.getPage(slug);
        expect({ subject, audience: after?.frontmatter?.household_audience, readers: after?.frontmatter?.readable_by })
          .toEqual({ subject, audience: before?.frontmatter?.household_audience, readers: before?.frontmatter?.readable_by });
        marks.push({ ok: reply.ok, code: reply.code, text: normalized(reply.text, [subject, slug, tail]).replace(/\d{4}-\d\d-\d\d/g, '<day>') });
      }
      expect(marks[0]).toEqual(marks[1]!);
      expect(marks[0]!.ok).toBe(true);
      return marks;
    } finally { await live.close(); }
  });

  // The owner speaking for itself through a one-member audience reads its private subject page when household_add places
  // the record, and the stored record carries the placement the reply named. A multi-user Rust session runs each call as its
  // own key's member and refuses an on-behalf-of header by design (session-dispatch.ts, reason=session_identity_header), so
  // on that run the case ends on that refusal with nothing written (AUDIENCE_HEADER_STOP).
  parityTest('household_add by the owner on behalf of itself stores the placement its reply names', {
    rustMultiuserStop: { ...AUDIENCE_HEADER_STOP, noEffect: async (engine) => { expect(await engine.getPage('household/supplies/soap-example')).toBeNull(); } },
    methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const ADULT = 'people/adult-example';
    const OWNER_KEY = 'tok-owner-self-audience';
    await put(engine, ADULT, { visibility: 'private', household_role: 'adult' }, { title: 'Adult Example' });
    await memberKey(engine); // a member besides the owner, so the brain serves several people
    await engine.insertAccessToken({ name: `owner-${OWNER_KEY}`, token_hash: hashToken(OWNER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    await bindKey(engine, { token: `owner-${OWNER_KEY}` }, 'owner');
    await bindCredential(engine, await legacyTokenByName(engine, `owner-${OWNER_KEY}`), { mayActFor: [`member:${FIXTURE_OWNER}`] });
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const result = await callTool(live.base, OWNER_KEY, 'household_add', { kind: 'supply', title: 'soap-example', cadence: '30d', about: [ADULT], request_id: randomUUID(),
        _meta: { hot_memory: 'off' } }, { 'X-Gbrain-On-Behalf-Of': FIXTURE_OWNER });
      const text = result.content[0]?.text ?? '';
      if (result.isError && rustArmMultiuser() !== 'off') {
        const refusal = JSON.parse(text) as { code?: string; message?: string; detail?: string };
        if (refusal.code === AUDIENCE_HEADER_STOP.code && refusal.detail === 'reason=session_identity_header') throw new MultiuserStopError(refusal.code, refusal.message ?? '');
      }
      const body = JSON.parse(text || '{}');
      expect({ isError: result.isError ?? false, slug: body.slug }).toEqual({ isError: false, slug: 'household/supplies/soap-example' });
      const stored = await engine.getPage(body.slug as string);
      expect({ reply: body.audience, stored: stored?.frontmatter?.household_audience }).toEqual({ reply: 'shared', stored: 'shared' });
      return { audience: body.audience, basis: body.placement_basis, readers: stored?.frontmatter?.readable_by ?? null };
    } finally { await live.close(); }
  });

  // The owner speaking for itself reads a page whose lineage is owner-only (derived from an owner-only source) when
  // household_add places the record, so the stored record is placed as the reply named. Lineage rows are written by SQL,
  // which the Rust arm refuses (requires raw_sql).
  parityTest('household_add by the owner on behalf of itself about a page derived from an owner-only source stores the placement its reply names', {
    requires: 'raw_sql', methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/child-example';
    const TEAM = 'team-a-example';
    const OWNER_KEY = 'tok-owner-lineage';
    await put(engine, CHILD, { household_role: 'child' }, { title: 'Child Example' });
    await memberKey(engine);
    await addGroup(engine, TEAM, [FIXTURE_MEMBER]);
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', '{"owner_only":true}'::jsonb)`);
    const [origin] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/vault-origin', 'note', 'Vault origin', 'vault') RETURNING id`);
    const [child] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [CHILD]);
    await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')`,
      [String(child!.id), String(origin!.id)]);
    await engine.insertAccessToken({ name: `owner-${OWNER_KEY}`, token_hash: hashToken(OWNER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    await bindKey(engine, { token: `owner-${OWNER_KEY}` }, 'owner');
    await bindCredential(engine, await legacyTokenByName(engine, `owner-${OWNER_KEY}`), { mayActFor: [`member:${FIXTURE_OWNER}`] });
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const result = await callTool(live.base, OWNER_KEY, 'household_add', { kind: 'deadline', title: 'tickets-example', due: '2027-01-15', team: TEAM, about: [CHILD],
        request_id: randomUUID(), _meta: { hot_memory: 'off' } }, { 'X-Gbrain-On-Behalf-Of': FIXTURE_OWNER });
      const body = JSON.parse(result.content[0]?.text || '{}');
      expect({ isError: result.isError ?? false, basis: body.placement_basis }).toEqual({ isError: false, basis: 'child_subject' });
      const stored = await engine.getPage(body.slug as string);
      expect({ reply: body.audience, stored: stored?.frontmatter?.household_audience }).toEqual({ reply: 'adults', stored: 'adults' });
      return { audience: body.audience, basis: body.placement_basis, readers: stored?.frontmatter?.readable_by ?? null };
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
