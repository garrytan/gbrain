/**
 * BrainEngine parity: three doctor checks from the rust-engine/main join (access_pages_read_by_nobody, owner_identity,
 * owner_only_marks_triggers), run through their doctor entries on every engine arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each check answers the same on PGLite, Postgres and Rust: status, message, details and fix, byte for
 *    byte. access_pages_read_by_nobody is not applicable with no members, ok while an enabled member reads every
 *    labelled page, and warns with a sample and the handover fix once a member is disabled or a folder rule admits no
 *    enabled reader. owner_identity names the owner page and counts the owner's identifiers by kind, and warns when an
 *    identifier is claimed twice, when several person pages carry the owner email, or when a Google source is bound to
 *    nobody on a brain with several people, and (owner-flip detection, GST-3216) when a source's recorded owner entity
 *    differs from the current one or an alternate owner page still holds live derived conversation facts. owner_only_marks_triggers finds every delete trigger, before and after an
 *    owner-only source.
 *  - Regression: on a Rust brain the three checks read through executeRaw (raw_sql) or ownerOnlyMarkTriggers (raw_sql),
 *    so each warned "health is unknown" with the typed refusal where PGLite answered.
 *  - Why existing coverage misses it: test/doctor-access-pages-read-by-nobody.test.ts, test/doctor-owner-identity.test.ts
 *    and test/engine-parity/owner-only-marks.test.ts run on the SQL engines only, or call the member, not the check.
 *  - Seam: the checks' doctor entries with a minimal DoctorContext (engine, a no-op heartbeat). Sources are written
 *    through the harness fixture. Source ids include an archived source and the pair `a-z` / `ab`, which byte order
 *    (COLLATE "C") sorts one way and the en_US collation the other, so the live source list must keep byte order on
 *    every arm. Source ids are lower-case ASCII, digits and `-` on every engine (SOURCE_ID_RE; the Rust store refuses
 *    any other), so a mixed-case or non-ASCII id cannot be written on every arm. Member, group, rule and page ids are
 *    lower-case ASCII without `-` at a sort-deciding position, where byte order and the en_US collation agree.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { DoctorContext, DoctorEntry } from '../../src/commands/doctor/context.ts';
import { accessPagesReadByNobodyEntry } from '../../src/commands/doctor/checks/access-pages-read-by-nobody.ts';
import { ownerIdentityEntry } from '../../src/commands/doctor/checks/owner-identity.ts';
import { ownerOnlyMarksTriggersEntry } from '../../src/commands/doctor/checks/owner-only-marks-triggers.ts';
import { addMember, disableMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { OWNER_ENTITY_RECORD_OP } from '../../src/core/identity/owner-entity-record.ts';
import { sourceSpeakerOwnerStamp } from '../../src/core/identity/speaker-owner.ts';
import { archiveSource, createSource, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const OWNER_MAIL = 'alice@example.com';

async function check(engine: BrainEngine, entry: DoctorEntry): Promise<Record<string, unknown>> {
  const ctx = { engine, progress: { heartbeat: () => undefined } } as unknown as DoctorContext;
  const checks = await entry.run(ctx);
  if (!Array.isArray(checks)) throw new Error(`${entry.name} stopped doctor`);
  const [only, ...rest] = checks;
  expect(rest).toEqual([]);
  return only as unknown as Record<string, unknown>;
}

/** Sources every case shares: an archived one, and live ids (`a-z`, `ab`) whose byte order differs from the en_US order. */
async function sources(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  for (const id of ['ab', 'alpha', 'a-z', 'zz-old']) await createSource(engine, backend, id);
  await archiveSource(engine, backend, 'zz-old');
}

const note = (title: string, readers?: string[]) => ({
  type: 'note', title, compiled_truth: `${title} notes.`, frontmatter: readers ? { readable_by: readers } : {},
}) as Parameters<BrainEngine['putPage']>[1];

describe('engine parity: doctor checks from the main join', () => {
  parityTest('access_pages_read_by_nobody: not applicable, ok, then the pages a disabled member and a folder rule leave unread',
    { methods: ['listAccessMemberStatuses', 'listAccessGroupMemberships', 'listPagesReadByNobody', 'listRulePagesReadByNobody', 'listAllSources', 'listAccessRules'] },
    async (engine, backend) => {
      await sources(engine, backend);
      const fresh = await check(engine, accessPagesReadByNobodyEntry);
      for (const id of ['owner-example', 'alice-example', 'bob-example', 'dave-example']) await addMember(engine, id);
      await engine.setConfig('access.owner_member', 'owner-example');
      await engine.addAccessGroupMembers('team-a', ['bob-example']);
      await engine.putPage('notes/bob-private-example', note('Bob private', ['bob-example']), { sourceId: 'default' });
      await engine.putPage('notes/team-a-example', note('Team A', ['group:team-a']), { sourceId: 'default' });
      await engine.putPage('calls/sync-example', note('Sync', ['bob-example', 'alice-example']), { sourceId: 'default' });
      await engine.putPage('memory/members/bob-example', note('Bob', ['bob-example']), { sourceId: 'default' });
      await engine.putPage('people/dave-example/onboarding', note('Onboarding', ['alice-example']), { sourceId: 'alpha' });
      await engine.putPage('closed/vault-example', note('Vault', ['!nobody']), { sourceId: 'default' });
      await engine.putPage('open/handbook-example', note('Handbook'), { sourceId: 'ab' });
      await engine.putPage('people/dave-example/old', note('Old onboarding'), { sourceId: 'zz-old' });
      const ok = await check(engine, accessPagesReadByNobodyEntry);
      await disableMember(engine, 'bob-example');
      await restrictFolder(engine, backend, 'alpha', 'people/dave-example/', 'rule',
        { ruleId: 'dave', readers: ['member:dave-example', 'member:owner-example'] });
      await restrictFolder(engine, backend, 'zz-old', 'people/dave-example/', 'rule', { ruleId: 'dave-old', readers: ['member:nobody-example'] });
      const leaver = await check(engine, accessPagesReadByNobodyEntry);
      await engine.tombstoneAccessMember('bob-example');
      await disableMember(engine, 'alice-example');
      const removed = await check(engine, accessPagesReadByNobodyEntry);
      expect(fresh).toMatchObject({ status: 'ok', readiness_state: 'not_applicable' });
      expect(ok).toMatchObject({ status: 'ok', details: { count: 0, partial: false } });
      expect(leaver).toMatchObject({ status: 'warn', details: { count: 3, partial: false,
        sample: ['alpha:people/dave-example/onboarding', 'default:notes/bob-private-example', 'default:notes/team-a-example'] } });
      expect((leaver.fix as { argv: string[] }).argv).toEqual(['gbrain', 'access', 'member', 'handover', 'bob-example']);
      expect(removed).toMatchObject({ status: 'warn' });
      return { fresh, ok, leaver, removed };
    });

  parityTest('owner_identity: the reserved page, an owner email, a shared identifier, an unbound Google source, several pages',
    { methods: ['listGoogleSourceMembers', 'listOwnerMemberLinks', 'listSourceRecords', 'listExactIdentityCandidates', 'readAccessMembers',
      'listSourceOwnerRecordRows', 'listSourceBoundMemberIds', 'listActiveDerivedOwnerEntities'] },
    async (engine, backend) => {
      await sources(engine, backend);
      const fresh = await check(engine, ownerIdentityEntry);
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await engine.insertAccessMemberLink('telegram', '1001', 'owner-example');
      await engine.insertAccessMemberLink('slack', 'U1', 'owner-example');
      const owner = await check(engine, ownerIdentityEntry);
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.',
        frontmatter: { email: OWNER_MAIL } }, { sourceId: 'alpha' });
      const page = await check(engine, ownerIdentityEntry);
      await addMember(engine, 'bob-example', { email: 'bob@example.com' });
      await createSource(engine, backend, 'mail-b', { kind: 'google', g_account: 'BOB@example.com' });
      await createSource(engine, backend, 'mail-old', { kind: 'google', g_account: OWNER_MAIL });
      await archiveSource(engine, backend, 'mail-old');
      const unbound = await check(engine, ownerIdentityEntry);
      await engine.putPage('people/alice-example-work', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.',
        frontmatter: { emails: [OWNER_MAIL] } }, { sourceId: 'a-z' });
      const several = await check(engine, ownerIdentityEntry);
      expect(fresh).toMatchObject({ status: 'ok', details: { owner_member_set: false, identifiers: 0, entity_basis: 'reserved_page' } });
      expect(owner).toMatchObject({ status: 'ok', details: { owner_member_set: true, identifiers: 3, identifier_kinds: ['member_email', 'member_link'], entity_basis: 'member_page' } });
      expect(page).toMatchObject({ status: 'ok', details: { entity_basis: 'identifier_page' } });
      expect(page.message).toContain('The owner page is people/alice-example.');
      expect(unbound).toMatchObject({ status: 'warn', details: { unbound_google_sources: 1 } });
      expect(several).toMatchObject({ status: 'warn', details: { several_pages: true, entity_basis: 'member_page' } });
      expect(JSON.stringify([owner, page, unbound, several])).not.toContain(OWNER_MAIL);
      return { fresh, owner, page, unbound, several };
    });

  parityTest('owner_only_marks_triggers: every delete trigger exists, before and after an owner-only source',
    { methods: ['ownerOnlyMarkTriggers', 'getConfig'] },
    async (engine, backend) => {
      const fresh = await check(engine, ownerOnlyMarksTriggersEntry);
      await createSource(engine, backend, 'diary', { owner_only: true });
      await engine.putPage('notes/diary-example', note('Diary'), { sourceId: 'diary' });
      const held = await check(engine, ownerOnlyMarksTriggersEntry);
      // `role` is left out: it is the database login (gbrain_test on CI Postgres, postgres elsewhere), which only the
      // fix line of a missing trigger prints.
      const { role: _role, ...state } = await engine.ownerOnlyMarkTriggers();
      expect(fresh).toMatchObject({ status: 'ok', details: { closed: false } });
      expect(held).toEqual(fresh);
      expect(state).toEqual({ missing: [], closed: false, rowSecurity: false, held: true, unflagged: false, deniedLogins: [], closedLogins: [] });
      return { fresh, held, state };
    });

  // Rust ignores `ensure` (the store has no triggers to create), so its answer must still be the whole state the SQL
  // engines return after their ensure pass, not a reply that looks like a write that did not happen.
  parityTest('ownerOnlyMarkTriggers with ensure returns the full state, before and after an owner-only source',
    { methods: ['ownerOnlyMarkTriggers'] },
    async (engine, backend) => {
      const ensured = async () => { const { role: _role, ...state } = await engine.ownerOnlyMarkTriggers({ ensure: true }); return state; };
      const fresh = await ensured();
      await createSource(engine, backend, 'diary', { owner_only: true });
      await engine.putPage('notes/diary-example', note('Diary'), { sourceId: 'diary' });
      const held = await ensured();
      const base = { missing: [], closed: false, rowSecurity: false, unflagged: false, deniedLogins: [], closedLogins: [] };
      expect(fresh).toEqual({ ...base, held: false });
      expect(held).toEqual({ ...base, held: true });
      return { fresh, held };
    });

  // The three owner-flip reads (src/core/identity/owner-entity-record.ts, speaker-owner.ts), one case each so each member has
  // its own parity proof on every arm. Source ids sort the same under the database collation and in byte order (master's
  // statement has no COLLATE, so `a-z` and `ab` would sort the en_US way on a Postgres brain, byte order on the Rust store).
  const flipSources = async (engine: BrainEngine, backend: ParityBackend) => {
    for (const id of ['beta', 'alpha', 'gamma', 'zz-old']) await createSource(engine, backend, id);
    await archiveSource(engine, backend, 'zz-old');
  };
  // A source's incarnation is a random id per brain, so it is compared as set / unset, in the row and in the entries that quote it.
  const normalizedRows = <R extends { source_incarnation: string; completed_keys: unknown }>(rows: R[]) => rows.map(r => ({ ...r, source_incarnation: r.source_incarnation.length > 0 ? 'set' : '',
    completed_keys: JSON.parse(JSON.stringify(r.completed_keys).split(r.source_incarnation).join('set')) as unknown }));

  parityTest('listSourceOwnerRecordRows: every live source, one source, an archived and an unknown source, with and without a recorded entry',
    { methods: ['listSourceOwnerRecordRows', 'insertOpCheckpointIfAbsent'] },
    async (engine, backend) => {
      await flipSources(engine, backend);
      const rows = (sourceId: string | null) => engine.listSourceOwnerRecordRows(OWNER_ENTITY_RECORD_OP, sourceId);
      const none = normalizedRows(await rows(null));
      const incarnation = (await rows('alpha'))[0]!.source_incarnation;
      const entry = { source_id: 'alpha', source_incarnation: incarnation, member: 'owner-example', entity_slug: 'people/old-alice', basis: 'identifier_page', recorded_at: '2026-01-01T00:00:00.000Z' };
      await engine.insertOpCheckpointIfAbsent(OWNER_ENTITY_RECORD_OP, 'alpha', [entry]);
      await engine.insertOpCheckpointIfAbsent('another-op', 'beta', [{ not: 'ours' }]);
      const recorded = { all: normalizedRows(await rows(null)), alpha: normalizedRows(await rows('alpha')), beta: normalizedRows(await rows('beta')),
        archived: normalizedRows(await rows('zz-old')), unknown: normalizedRows(await rows('nope')), empty: normalizedRows(await rows('')) };
      expect(none.map(r => [r.source_id, r.completed_keys])).toEqual([['alpha', null], ['beta', null], ['default', null], ['gamma', null]]);
      expect(recorded.alpha).toEqual([{ source_id: 'alpha', source_incarnation: 'set', completed_keys: [{ ...entry, source_incarnation: 'set' }] }]);
      expect(recorded.beta).toEqual([{ source_id: 'beta', source_incarnation: 'set', completed_keys: null }]);
      expect(recorded.archived).toEqual([]);
      expect(recorded.unknown).toEqual([]);
      expect(recorded.empty).toEqual(recorded.all);
      return { none, recorded };
    });

  parityTest('listSourceBoundMemberIds: no member is bound to a source, and sourceSpeakerOwnerStamp falls back to the sole person',
    { methods: ['listSourceBoundMemberIds'] },
    async (engine, backend) => {
      await flipSources(engine, backend);
      const before = { alpha: await engine.listSourceBoundMemberIds('alpha'), none: await engine.listSourceBoundMemberIds('nope'), stamp: await sourceSpeakerOwnerStamp(engine, 'alpha') };
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      const alone = await sourceSpeakerOwnerStamp(engine, 'alpha');
      await addMember(engine, 'bob-example', { email: 'bob@example.com' });
      const shared = await sourceSpeakerOwnerStamp(engine, 'alpha');
      expect(before.alpha).toEqual([]);
      expect(before.none).toEqual([]);
      expect(alone).toEqual({ member: 'owner-example' });
      expect(shared).toBeNull();
      return { before, alone, shared };
    });

  parityTest('listActiveDerivedOwnerEntities: live conversation facts only, per source, each slug once, in slug order',
    { methods: ['listActiveDerivedOwnerEntities', 'insertFacts'] },
    async (engine, backend) => {
      await flipSources(engine, backend);
      const derived = (slug: string, text: string, extra: Record<string, unknown> = {}) => ({ fact: text, entity_slug: slug, kind: 'fact', visibility: 'private',
        source: 'cli:extract-conversation-facts:v1', row_num: null, source_markdown_slug: 'meetings/one', ...extra }) as never;
      await engine.insertFacts([
        derived('people/live', 'live'),
        derived('people/live', 'live again', { source: 'cli:extract-conversation-facts:v2' }),
        derived('people/expired', 'expired', { expired_at: new Date('2026-02-01T00:00:00.000Z') }),
        derived('people/lapsed', 'lapsed', { valid_until: new Date('2020-01-01T00:00:00.000Z') }),
        derived('people/future', 'future', { valid_until: new Date('2999-01-01T00:00:00.000Z') }),
        derived('people/audit', 'EXTRACTION_COMPLETE', { source: 'cli:extract-conversation-facts:terminal:v2' }),
        derived('people/legacy-audit', 'EXTRACTION_COMPLETE', { source: 'cli:extract-conversation-facts:terminal' }),
        derived('people/typed', 'typed', { source: 'mcp:put_fact' }),
      ], { source_id: 'alpha' });
      await engine.insertFacts([derived('people/elsewhere', 'other source'), derived('people/live', 'live in beta')], { source_id: 'beta' });
      const slugs = ['people/typed', 'people/future', 'people/lapsed', 'people/audit', 'people/legacy-audit', 'people/expired', 'people/live', 'people/elsewhere', 'people/future', 'people/nobody'];
      const out = { alpha: await engine.listActiveDerivedOwnerEntities('alpha', slugs), beta: await engine.listActiveDerivedOwnerEntities('beta', slugs),
        gamma: await engine.listActiveDerivedOwnerEntities('gamma', slugs), unknown: await engine.listActiveDerivedOwnerEntities('nope', slugs),
        asked: await engine.listActiveDerivedOwnerEntities('alpha', ['people/live', 'people/live']), noSlugs: await engine.listActiveDerivedOwnerEntities('alpha', []) };
      expect(out.alpha).toEqual(['people/future', 'people/live']);
      expect(out.beta).toEqual(['people/elsewhere', 'people/live']);
      expect(out.gamma).toEqual([]);
      expect(out.unknown).toEqual([]);
      expect(out.asked).toEqual(['people/live']);
      expect(out.noSlugs).toEqual([]);
      return out;
    });

  // The owner-flip reads (src/core/identity/owner-entity-record.ts, speaker-owner.ts): the Rust store answers each from its
  // records. A Rust brain holds no member-source binding, so the bound-member read is compared on a brain with none.
  parityTest('owner_identity owner flips: a recorded prior owner entity, and an alternate owner page with live derived facts',
    { methods: ['listSourceOwnerRecordRows', 'listSourceBoundMemberIds', 'listActiveDerivedOwnerEntities', 'insertOpCheckpointIfAbsent', 'insertFacts'] },
    async (engine, backend) => {
      // Not `sources()`: master's statement orders the sources by `s.id` under the database collation, which sorts `a-z` and
      // `ab` the en_US way on a Postgres brain; these ids sort the same under it and in byte order, as the Rust store sorts.
      for (const id of ['beta', 'alpha', 'gamma', 'zz-old']) await createSource(engine, backend, id);
      await archiveSource(engine, backend, 'zz-old');
      const incarnations = async (sourceId: string | null) => normalizedRows(await engine.listSourceOwnerRecordRows(OWNER_ENTITY_RECORD_OP, sourceId));
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      const person = (title: string) => ({ type: 'person', title, compiled_truth: 'A person.', frontmatter: { email: OWNER_MAIL } }) as Parameters<BrainEngine['putPage']>[1];
      await engine.putPage('people/alice-example', person('Alice Example'), { sourceId: 'alpha' });
      await engine.putPage('people/alice-example-work', person('Alice Example Work'), { sourceId: 'alpha' });
      const before = await check(engine, ownerIdentityEntry);
      const unrecorded = await incarnations(null);
      const incarnation = (await engine.listSourceOwnerRecordRows(OWNER_ENTITY_RECORD_OP, 'alpha'))[0]!.source_incarnation;
      const entry = (entity: string) => ({ source_id: 'alpha', source_incarnation: incarnation, member: 'owner-example', entity_slug: entity,
        basis: 'identifier_page', recorded_at: '2026-01-01T00:00:00.000Z' });
      await engine.insertOpCheckpointIfAbsent(OWNER_ENTITY_RECORD_OP, 'alpha', [entry('people/old-alice')]);
      const recorded = { all: await incarnations(null), alpha: await incarnations('alpha'), archived: await incarnations('zz-old'), none: await incarnations('nope') };
      const recordedFlip = await check(engine, ownerIdentityEntry);
      const derived = (slug: string, text: string, extra: Record<string, unknown> = {}) => ({ fact: text, entity_slug: slug, kind: 'fact', visibility: 'private',
        source: 'cli:extract-conversation-facts:v1', row_num: null, source_markdown_slug: 'meetings/one', ...extra }) as never;
      await engine.insertFacts([
        derived('people/alice-example-work', 'live'),
        derived('people/alice-example-work', 'expired', { expired_at: new Date('2026-02-01T00:00:00.000Z') }),
        derived('people/lapsed', 'lapsed', { valid_until: new Date('2020-01-01T00:00:00.000Z') }),
        derived('people/future', 'future', { valid_until: new Date('2999-01-01T00:00:00.000Z') }),
        derived('people/audit', 'EXTRACTION_COMPLETE', { source: 'cli:extract-conversation-facts:terminal:v2' }),
        derived('people/typed', 'typed', { source: 'mcp:put_fact' }),
      ], { source_id: 'alpha' });
      await engine.insertFacts([derived('people/elsewhere', 'other source')], { source_id: 'beta' });
      const slugs = ['people/typed', 'people/future', 'people/lapsed', 'people/audit', 'people/alice-example-work', 'people/elsewhere', 'people/future', 'people/nobody'];
      const active = { alpha: await engine.listActiveDerivedOwnerEntities('alpha', slugs), beta: await engine.listActiveDerivedOwnerEntities('beta', slugs),
        none: await engine.listActiveDerivedOwnerEntities('nope', slugs) };
      const derivedFlip = await check(engine, ownerIdentityEntry);
      const bound = { alpha: await engine.listSourceBoundMemberIds('alpha'), stamp: await sourceSpeakerOwnerStamp(engine, 'alpha') };
      expect(before).toMatchObject({ status: 'ok' });
      expect(unrecorded.map(r => [r.source_id, r.completed_keys])).toEqual([['alpha', null], ['beta', null], ['default', null], ['gamma', null]]);
      expect(recorded.alpha).toHaveLength(1);
      expect(recorded.archived).toEqual([]);
      expect(recorded.none).toEqual([]);
      expect(recordedFlip).toMatchObject({ status: 'warn' });
      expect(active.alpha).toEqual(['people/alice-example-work', 'people/future']);
      expect(active.beta).toEqual(['people/elsewhere']);
      expect(active.none).toEqual([]);
      expect(derivedFlip).toMatchObject({ status: 'warn' });
      const fromEntities = (c: Record<string, unknown>) => ((c.details as { owner_entity_changed: { from_entity: string }[] }).owner_entity_changed).map(f => f.from_entity);
      expect(fromEntities(recordedFlip)).toEqual(['people/old-alice']);
      expect(fromEntities(derivedFlip)).toEqual(['people/old-alice', 'people/alice-example-work']);
      expect(bound.alpha).toEqual([]);
      expect(bound.stamp).toEqual({ member: 'owner-example' });
      return { before, unrecorded, recorded, recordedFlip, active, derivedFlip, bound };
    });
});
