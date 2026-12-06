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
import { describe, expect, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MEMBER_KEY_SERVED_STOP, MultiuserStopError, SESSION_REFUSAL_CODE, SESSION_REFUSAL_MESSAGE, parityArms, rustArmMultiuser } from './harness.ts';
import { FIXTURE_MEMBER, FIXTURE_OWNER, bindKey } from './bound-key.ts';
import { addGroup, bindCredential, legacyTokenByName } from '../../src/core/access/members.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { callTool, startServeHttp } from '../helpers/live-mcp-servers.ts';
import { hashToken } from '../../src/core/utils.ts';
import { placedReaders, type SubjectHidden } from '../../src/core/household/placement.ts';
import { storedWriterSubjectReadings } from '../../src/core/persistence/page-visibility.ts';
import type { WriteAuthority } from '../../src/core/persistence/model.ts';
import * as authorityModule from '../../src/core/persistence/authority.ts';
import { HIDDEN, MISSING, OPEN, SECRET_TEXT, put, memberKey, rawCall, held, normalized } from './member-hidden-fixture.ts';

const { parityTest } = parityArms(testBackends());
/** A multi-user session's refusal of a request that names an audience (src/mcp/session-dispatch.ts), by design: such a session runs each call as its own key's member. */
const AUDIENCE_HEADER_STOP = { code: 'permission_denied', owner: 'multi-user sessions: audience headers',
  message: "A multi-user session on this brain runs each call as its own key's member only, so a request that names another person, audience, guest or room is refused.", due: '2026-12-31' };
/**
 * The network server's refusal of the member list a household team placement reads (assertTeamPlacement:
 * listActiveAccessMembers), which no served read group carries yet: a remote caller's household_add with a team stops
 * there on the served arm, with nothing written.
 */
const SERVED_TEAM_MEMBERS_STOP = { code: 'engine_capability_missing', owner: 'network server: the member list a team placement reads',
  message: "listActiveAccessMembers cannot run from a second process on this brain: a remote caller's write is not sent to the brain owner, so nothing ran.", due: '2026-12-31', served: true };
/** Ends a multi-user run on the refusal one of the two stops above names; any other answer is left to the case. */
function stopOnMultiuserRefusal(result: { isError?: boolean; content: Array<{ text?: string }> }): void {
  if (!result.isError || rustArmMultiuser() === 'off') return;
  const refusal = JSON.parse(result.content[0]?.text || '{}') as { code?: string; message?: string; detail?: string };
  if (refusal.code === AUDIENCE_HEADER_STOP.code && refusal.detail === 'reason=session_identity_header') throw new MultiuserStopError(refusal.code, refusal.message ?? '');
  if (refusal.code === SERVED_TEAM_MEMBERS_STOP.code && String(refusal.detail ?? '').startsWith('member=listActiveAccessMembers ')) throw new MultiuserStopError(refusal.code, refusal.message ?? '');
}
/** Nothing the owner-lineage case files exists: no household record about the child, in the household folders or the team's. */
const noLineageRecord = async (engine: import('../../src/core/engine.ts').BrainEngine) => {
  const slugs = [...await engine.getAllSlugs()].filter(slug => slug.startsWith('household/') || slug.startsWith('team/'));
  expect(slugs).toEqual([]);
};
/** A household record stored as written (no placement), so twin records differ only in what they are about. */
const putRecord = (engine: import('../../src/core/engine.ts').BrainEngine, slug: string, frontmatter: Record<string, unknown>) =>
  engine.putPage(slug, { type: 'household' as never, title: slug.split('/').at(-1)!, compiled_truth: `# ${slug.split('/').at(-1)}`, timeline: '',
    frontmatter: { household_schema: 1, status: 'active', ...frontmatter } });
const noEffect = async (engine: import('../../src/core/engine.ts').BrainEngine) => { expect((await engine.getPage(HIDDEN))?.compiled_truth).toBe(SECRET_TEXT); };

/**
 * Marks `slug` (a page in the default source) as derived from a page of an owner-only source, through typed engine
 * writes every engine serves: the owner-only source, its page, and the derivation edge from that page to `slug`.
 */
async function deriveFromOwnerOnlySource(engine: import('../../src/core/engine.ts').BrainEngine, slug: string): Promise<void> {
  await engine.insertSource({ id: 'vault', name: 'vault', local_path: null, config: { owner_only: true } });
  await engine.putPage('notes/vault-origin', { type: 'note' as never, title: 'Vault origin', compiled_truth: 'Vault origin.', timeline: '', frontmatter: {} }, { sourceId: 'vault' });
  const origin = await engine.getPage('notes/vault-origin', { sourceId: 'vault' });
  const derived = await engine.getPage(slug, { sourceId: 'default' });
  await engine.recordDerivationEdges({ table: 'pages', id: String(derived!.id) }, 'default', [{ table: 'pages', id: String(origin!.id) }]);
}

/** The owner files a team record about a child page derived from an owner-only source, speaking for itself through an
 * audience header (`header`) or with its own key alone. `emptySourceList` makes the brain's owner-only source list read
 * empty while the page keeps its lineage, as a Rust brain keeps a page's owner-only mark after its last owner-only source
 * is removed. On a multi-user Rust run an audience header ends the case on AUDIENCE_HEADER_STOP, and the owner's own key on the
 * network server ends it on SERVED_TEAM_MEMBERS_STOP, each with nothing written.
 */
async function ownerLineageCase(engine: import('../../src/core/engine.ts').BrainEngine, emptySourceList: boolean, header = true, previousFormat = false, childRole = true) {
  const CHILD = 'people/child-example';
  const TEAM = 'team-a-example';
  const OWNER_KEY = 'tok-owner-lineage';
  await put(engine, CHILD, childRole ? { household_role: 'child' } : {}, { title: 'Child Example' });
  await memberKey(engine);
  await addGroup(engine, TEAM, [FIXTURE_MEMBER]);
  await deriveFromOwnerOnlySource(engine, CHILD);
  await engine.insertAccessToken({ name: `owner-${OWNER_KEY}`, token_hash: hashToken(OWNER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
    source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
  await bindKey(engine, { token: `owner-${OWNER_KEY}` }, 'owner');
  if (header) await bindCredential(engine, await legacyTokenByName(engine, `owner-${OWNER_KEY}`), { mayActFor: [`member:${FIXTURE_OWNER}`] });
  if (emptySourceList) (engine as { readOwnerOnlySourcesPresent: () => Promise<boolean> }).readOwnerOnlySourcesPresent = async () => false;
  const live = await startServeHttp(engine, { surface: 'full' });
  try {
    const add = (requestId = randomUUID()) => callTool(live.base, OWNER_KEY, 'household_add', { kind: 'deadline', title: 'tickets-example', due: '2027-01-15', team: TEAM, about: [CHILD],
      request_id: requestId, _meta: { hot_memory: 'off' } }, header ? { 'X-Gbrain-On-Behalf-Of': FIXTURE_OWNER } : {});
    // The placement the reply names: a child subject keeps the team record to the adults; a subject with no role does not.
    const placed = childRole ? { basis: 'child_subject', audience: 'adults' } : { basis: 'team', audience: 'team' };
    if (previousFormat) {
      // A write admitted before requests recorded whether they read as the owner, about a page only the owner reads, is
      // held for resubmission rather than placed: its admission no longer tells which placement its reply would name.
      const read = authorityModule.submissionAuthority;
      const spy = spyOn(authorityModule, 'submissionAuthority').mockImplementation(async (...args) => {
        const { ownerReads: _recorded, ...previous } = await read(...args);
        return previous;
      });
      const firstId = randomUUID();
      let first;
      try { first = await add(firstId); } finally { spy.mockRestore(); }
      stopOnMultiuserRefusal(first);
      const firstBody = JSON.parse(first.content[0]?.text || '{}');
      if (!childRole) {
        // Reading the subject and treating it as missing place the record the same way, so nothing is held.
        expect({ isError: first.isError ?? false, basis: firstBody.placement_basis, audience: firstBody.audience,
          stored: (await engine.getPage(firstBody.slug as string))?.frontmatter?.household_audience }).toEqual({ isError: false, ...placed, stored: placed.audience });
        return { audience: firstBody.audience, basis: firstBody.placement_basis };
      }
      expect({ isError: first.isError ?? false, code: firstBody.code ?? null, writeError: firstBody.write_error ?? null,
        stored: firstBody.slug ? (await engine.getPage(firstBody.slug as string))?.frontmatter?.household_audience ?? 'missing' : null })
        .toEqual({ isError: true, code: 'write_resubmit_required', writeError: 'write_resubmit_required', stored: null });
      // The refusal names what may already be saved (a subject role the same request set) and that a resend needs a new request ID.
      expect(String(firstBody.message)).toContain('the record was not written');
      expect(String(firstBody.message)).toContain('may already be saved');
      expect(String(firstBody.suggestion ?? '')).toContain('new request_id');
      const receipt = await callTool(live.base, OWNER_KEY, 'get_write_request', { request_id: firstId }, header ? { 'X-Gbrain-On-Behalf-Of': FIXTURE_OWNER } : {});
      const receiptBody = JSON.parse(receipt.content[0]?.text || '{}');
      expect({ state: receiptBody.state, code: receiptBody.diagnosis?.code ?? null, writeError: receiptBody.write_error ?? receiptBody.diagnosis?.write_error ?? null })
        .toEqual({ state: 'failed', code: 'write_resubmit_required', writeError: 'write_resubmit_required' });
      // The receipt a pending caller reads later says the same as the refusal: a subject role may already be saved.
      expect(String(receiptBody.write_error_message ?? '')).toContain('may already be saved');
      expect(String(receiptBody.write_error_message ?? '')).not.toContain('nothing was saved');
      expect(String(receiptBody.suggestion ?? '')).toContain('new request_id');
    }
    const result = await add();
    stopOnMultiuserRefusal(result);
    const body = JSON.parse(result.content[0]?.text || '{}');
    expect({ isError: result.isError ?? false, basis: body.placement_basis }).toEqual({ isError: false, basis: placed.basis });
    const stored = await engine.getPage(body.slug as string);
    expect({ reply: body.audience, stored: stored?.frontmatter?.household_audience }).toEqual({ reply: placed.audience, stored: placed.audience });
    return { audience: body.audience, basis: body.placement_basis, readers: stored?.frontmatter?.readable_by ?? null };
  } finally { await live.close(); }
}

describe('a member\'s calls that find a private page by name or by subject', () => {
  parityTest('extract_entities naming a private person the member cannot read skips it and writes nothing', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(noEffect), methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'], timeout: 120_000,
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
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'], timeout: 120_000,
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
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity'], timeout: 120_000,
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

  // A record the owner filed stays as stored when a member who cannot read its subject marks it: the mark answers exactly as
  // it does on the twin record about a missing page, whether the record is shared or a child's record kept to the adults.
  parityTest('household_mark on a stored record about a page the member cannot read answers as for the record about a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const ADULT = 'people/adult-example';
    const CHILD = 'people/child-example';
    const TEAM = 'team-a-example';
    await put(engine, ADULT, { visibility: 'private', household_role: 'adult' }, { title: 'Adult Example' });
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Child Example' });
    await memberKey(engine);
    await addGroup(engine, 'household-adults', [FIXTURE_MEMBER]);
    await addGroup(engine, TEAM, [FIXTURE_MEMBER]);
    const shapes = [
      { subject: ADULT, event: 'bought', slugs: ['household/supplies/soap-example', 'household/supplies/tape-example'],
        fm: { kind: 'supply', cadence: '30d', household_audience: 'shared', readable_by: await placedReaders(engine, 'shared') } },
      { subject: CHILD, event: 'done', slugs: ['household/kids/deadline/tickets-example', 'household/kids/deadline/jerseys-example'],
        fm: { kind: 'deadline', due: '2027-01-15', audience: 'team', team: TEAM, household_audience: 'adults', readable_by: await placedReaders(engine, 'adults') } },
    ];
    for (const shape of shapes) {
      await putRecord(engine, shape.slugs[0]!, { ...shape.fm, about: [shape.subject] });
      await putRecord(engine, shape.slugs[1]!, { ...shape.fm, about: [MISSING] });
    }
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const out = [];
      for (const shape of shapes) {
        const marks = [];
        for (const [i, subject] of [shape.subject, MISSING].entries()) {
          const slug = shape.slugs[i]!;
          const before = await engine.getPage(slug);
          const reply = await rawCall(live.base, 'household_mark', { slug, event: shape.event });
          const after = await engine.getPage(slug);
          marks.push({ ok: reply.ok, code: reply.code, text: normalized(reply.text, [subject, slug]).replace(/\d{4}-\d\d-\d\d/g, '<day>'),
            kept: after?.frontmatter?.household_audience === before?.frontmatter?.household_audience
              && JSON.stringify(after?.frontmatter?.readable_by) === JSON.stringify(before?.frontmatter?.readable_by),
            audience: after?.frontmatter?.household_audience ?? null });
        }
        expect({ kind: shape.fm.kind, hidden: marks[0] }).toEqual({ kind: shape.fm.kind, hidden: marks[1]! });
        // The shared supply narrows to the adults; the kids-folder team record is refused rather than widened.
        expect({ kind: shape.fm.kind, ok: marks[0]!.ok, code: marks[0]!.code || null, audience: marks[0]!.audience })
          .toEqual(shape.fm.kind === 'supply' ? { kind: 'supply', ok: true, code: null, audience: 'adults' } : { kind: 'deadline', ok: false, code: 'household_reclassify', audience: 'adults' });
        out.push(marks[0]);
      }
      return out;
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
  // household_add places the record, so the stored record is placed as the reply named.
  parityTest('household_add by the owner on behalf of itself about a page derived from an owner-only source stores the placement its reply names', {
    rustMultiuserStop: { ...AUDIENCE_HEADER_STOP, noEffect: noLineageRecord },
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, (engine) => ownerLineageCase(engine, false));

  // The same, when the owner-only source list reads empty but the page is still marked owner-only: the stored record is
  // still placed as the reply named.
  parityTest('household_add by the owner on behalf of itself about a page still marked owner-only after its source list reads empty stores the placement its reply names', {
    rustMultiuserStop: { ...AUDIENCE_HEADER_STOP, noEffect: noLineageRecord },
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, (engine) => ownerLineageCase(engine, true));

  // The owner's own key, with no audience, likewise.
  parityTest('household_add by the owner\'s own key about a page still marked owner-only after its source list reads empty stores the placement its reply names', {
    rustMultiuserStop: { ...SERVED_TEAM_MEMBERS_STOP, noEffect: noLineageRecord },
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, (engine) => ownerLineageCase(engine, true, false));

  // A remote caller that gives a readable subject its role re-places the records about it; a second subject it cannot read
  // weighs on that exactly as a missing page does, in the reply's records_replaced and in what is written.
  // A multi-user brain names an owner and opens no session for a key bound to no member, so on those runs the case ends on
  // that refusal with nothing rewritten.
  parityTest('household_add with about_role re-places records as if a second subject the caller cannot read were missing', {
    rustMultiuserStop: { code: SESSION_REFUSAL_CODE, message: SESSION_REFUSAL_MESSAGE, owner: 'multi-user sessions: unbound keys', due: '2026-12-31',
      noEffect: async (engine) => {
        // Nothing the call writes exists: no new supply, no subject role, no re-placed record.
        expect(await engine.getPage('household/supplies/soap-0')).toBeNull();
        expect([(await engine.getPage('people/sam-example'))?.frontmatter?.household_role ?? null, (await engine.getPage('household/deadlines/tickets-example'))?.frontmatter?.household_audience])
          .toEqual([null, 'team']);
      } },
    methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/child-example';
    const TEAM = 'team-a-example';
    const CALLER_KEY = 'tok-role-writer';
    await put(engine, CHILD, { visibility: 'private', household_role: 'child' }, { title: 'Child Example' });
    await addGroup(engine, TEAM, []);
    const twins = [{ subject: 'people/sam-example', other: CHILD, record: 'household/deadlines/tickets-example' },
      { subject: 'people/sue-example', other: MISSING, record: 'household/deadlines/jerseys-example' }];
    for (const t of twins) {
      await put(engine, t.subject, {}, { title: t.subject });
      await putRecord(engine, t.record, { kind: 'deadline', due: '2027-01-15', audience: 'team', team: TEAM, household_audience: 'team', about: [t.subject, t.other] });
    }
    await engine.insertAccessToken({ name: `writer-${CALLER_KEY}`, token_hash: hashToken(CALLER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const out = [];
      for (const [i, t] of twins.entries()) {
        const before = await engine.getPage(t.record);
        const result = await callTool(live.base, CALLER_KEY, 'household_add', { kind: 'supply', title: `soap-${i}`, cadence: '30d', about: [t.subject], about_role: 'adult',
          request_id: randomUUID(), _meta: { hot_memory: 'off' } });
        const text = result.content[0]?.text ?? '';
        const body = JSON.parse(text || '{}');
        if (result.isError && rustArmMultiuser() !== 'off' && body.code === SESSION_REFUSAL_CODE && body.message === SESSION_REFUSAL_MESSAGE) throw new MultiuserStopError(body.code, body.message);
        const after = await engine.getPage(t.record);
        out.push({ isError: result.isError ?? false, code: body.code ?? null, replaced: (body.records_replaced ?? []).map((s: string) => s === t.record ? '<record>' : s),
          audience: after?.frontmatter?.household_audience ?? null, rewritten: String(after?.updated_at) !== String(before?.updated_at) });
      }
      expect(out[0]).toEqual(out[1]!);
      expect({ isError: out[0]!.isError, code: out[0]!.code, replaced: out[0]!.replaced }).toEqual({ isError: false, code: null, replaced: [] });
      return out;
    } finally { await live.close(); }
  });

  // A stored write reads owner-only lineage as the owner only when its request did: a key bound to the owner after the
  // write was admitted (or a request that could not read the owner policy) gains nothing at storage, whether or not the
  // owner-only source list still names the source. A write admitted before requests recorded this (no ownerReads) is
  // judged both ways, and its placement is held for resubmission when the two place it differently.
  parityTest('a stored write reads a page still marked owner-only as the owner only when its request read as the owner', {
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, async (engine) => {
    const CHILD = 'people/child-example';
    const OWNER_KEY = 'tok-owner-ceiling';
    const ABSENT = 'people/absent-example';
    await put(engine, CHILD, { household_role: 'child' }, { title: 'Child Example' });
    await deriveFromOwnerOnlySource(engine, CHILD);
    await engine.insertAccessToken({ name: `owner-${OWNER_KEY}`, token_hash: hashToken(OWNER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    await bindKey(engine, { token: `owner-${OWNER_KEY}` }, 'owner');
    const ref = await legacyTokenByName(engine, `owner-${OWNER_KEY}`);
    const authority: WriteAuthority = { version: 1, principal: { kind: 'legacy_token', id: String(ref.id) }, remote: true, sourceId: 'default', sourceIncarnation: '', excludePrivate: true,
      scopes: ['read', 'write'], operations: null, slugPrefixes: null, takesHolders: ['world'], autoLinkTrusted: false };
    const native = engine.readOwnerOnlySourcesPresent.bind(engine);
    const hidden: Record<string, unknown> = {};
    for (const list of ['listed', 'emptyList'] as const) {
      (engine as { readOwnerOnlySourcesPresent: () => Promise<boolean> }).readOwnerOnlySourcesPresent = list === 'listed' ? native : async () => false;
      // Each reading a stored write judges its subjects by, answered for one page.
      const answers = async (readings: SubjectHidden, slug: string) => Promise.all((typeof readings === 'function' ? [readings] : readings).map(read => read(slug)));
      hidden[list] = { notOwner: await answers(storedWriterSubjectReadings(engine, { ...authority, ownerReads: false }, 'default'), CHILD),
        owner: await answers(storedWriterSubjectReadings(engine, { ...authority, ownerReads: true }, 'default'), CHILD),
        previousFormat: await answers(storedWriterSubjectReadings(engine, authority, 'default'), CHILD),
        previousFormatAbsent: await answers(storedWriterSubjectReadings(engine, authority, 'default'), ABSENT),
        previousFormatOwnerWrite: await answers(storedWriterSubjectReadings(engine, { ...authority, ownerWrite: `member:${FIXTURE_OWNER}` }, 'default'), CHILD),
        // A local write is not judged by a remote reader, so it has one reading.
        previousFormatLocal: typeof storedWriterSubjectReadings(engine, { ...authority, remote: false }, 'default') };
    }
    // A write with no record of its request's owner read is judged both ways, as the owner first (placement holds it only
    // when the two place it differently); an owner page write recorded at admission is judged as the owner alone.
    const expected = { notOwner: [true], owner: [false], previousFormat: [false, true], previousFormatAbsent: [false, false], previousFormatOwnerWrite: [false], previousFormatLocal: 'function' };
    expect(hidden).toEqual({ listed: expected, emptyList: expected });
    return hidden;
  });

  // An owner write admitted before requests recorded whether they read as the owner, about a page only the owner reads, is
  // held for resubmission; sent again, it stores the placement its reply names.
  parityTest('household_add by the owner, admitted before requests recorded the owner read, is held for resubmission and stores the placement its reply names when sent again', {
    rustMultiuserStop: { ...AUDIENCE_HEADER_STOP, noEffect: noLineageRecord },
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, (engine) => ownerLineageCase(engine, true, true, true));

  // The same write about a page only the owner reads that has no household role is placed the same way whether the page
  // is read or treated as missing, so it is not held.
  parityTest('household_add by the owner, admitted before requests recorded the owner read, about an owner-only page with no role is placed without a resubmission', {
    rustMultiuserStop: { ...AUDIENCE_HEADER_STOP, noEffect: noLineageRecord },
    methods: ['putPage', 'insertAccessToken', 'getPage', 'insertSource', 'recordDerivationEdges'], timeout: 120_000,
  }, (engine) => ownerLineageCase(engine, true, true, true, false));

  // A role change re-places only the records the caller can read: a record it cannot read is left as it is, so the call
  // answers as it would with no such record.
  parityTest('household_add with about_role leaves a record the caller cannot read as it is and answers as if it were not there', {
    rustMultiuserStop: { code: SESSION_REFUSAL_CODE, message: SESSION_REFUSAL_MESSAGE, owner: 'multi-user sessions: unbound keys', due: '2026-12-31',
      noEffect: async (engine) => {
        // Nothing the call writes exists: no new supply, no subject role, no re-placed record.
        expect(await engine.getPage('household/supplies/rope-0')).toBeNull();
        expect([(await engine.getPage('people/rae-example'))?.frontmatter?.household_role, (await engine.getPage('household/supplies/twine-example'))?.frontmatter?.household_audience])
          .toEqual(['helper', 'shared']);
      } },
    methods: ['putPage', 'insertAccessToken', 'getPage'], timeout: 120_000,
  }, async (engine) => {
    const HIDDEN = 'people/hal-example';
    const RECORD = 'household/supplies/twine-example';
    const CALLER_KEY = 'tok-role-writer-2';
    await put(engine, HIDDEN, { visibility: 'private', household_role: 'adult' }, { title: 'Hal Example' });
    const twins = ['people/rae-example', 'people/ron-example'];
    for (const subject of twins) await put(engine, subject, { household_role: 'helper' }, { title: subject });
    await putRecord(engine, RECORD, { kind: 'supply', cadence: '30d', visibility: 'private', household_audience: 'shared',
      readable_by: await placedReaders(engine, 'shared'), about: [twins[0], HIDDEN] });
    await engine.insertAccessToken({ name: `writer-${CALLER_KEY}`, token_hash: hashToken(CALLER_KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const before = await engine.getPage(RECORD);
      const out = [];
      for (const [i, subject] of twins.entries()) {
        const result = await callTool(live.base, CALLER_KEY, 'household_add', { kind: 'supply', title: `rope-${i}`, cadence: '30d', about: [subject], about_role: 'adult',
          request_id: randomUUID(), _meta: { hot_memory: 'off' } });
        const body = JSON.parse(result.content[0]?.text || '{}');
        if (result.isError && rustArmMultiuser() !== 'off' && body.code === SESSION_REFUSAL_CODE && body.message === SESSION_REFUSAL_MESSAGE) throw new MultiuserStopError(body.code, body.message);
        out.push({ isError: result.isError ?? false, code: body.code ?? null, replaced: body.records_replaced ?? null, role: (await engine.getPage(subject))?.frontmatter?.household_role ?? null });
      }
      expect(out[0]).toEqual({ isError: false, code: null, replaced: [], role: 'adult' });
      expect(out[0]).toEqual(out[1]!);
      const after = await engine.getPage(RECORD);
      expect({ fm: after?.frontmatter, updated: String(after?.updated_at) }).toEqual({ fm: before?.frontmatter, updated: String(before?.updated_at) });
      return out;
    } finally { await live.close(); }
  });

  // A deleted subject classifies nothing: a record about it stays with the adults, the way a record about a missing page does.
  parityTest('household_add about deleted subject pages, with no about_role, places each record as a record about a missing page', {
    rustMultiuserStop: MEMBER_KEY_SERVED_STOP(), methods: ['putPage', 'insertAccessToken', 'getPage', 'getTags', 'getLinks', 'getBacklinks', 'getRawData', 'getOntology', 'listTakes', 'getAllSlugs', 'getTimeline', 'listFactsByEntity', 'softDeletePage'], timeout: 120_000,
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
