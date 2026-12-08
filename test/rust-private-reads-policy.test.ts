/**
 * Which caller records the Rust engine's page and fact policy translator serves under `excludePrivate`
 * (src/core/rust-engine/store-members/private-provenance.ts storePageTextPolicy and storePrivacyPolicy).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a read with no caller record, an empty record, a remote caller with no member, with a member identity or a
 *    private-readable grant, an unrestricted remote caller, a member with an audience (whose policy text is the member's),
 *    the local and remote owner, the remote owner's lineage read (the opt-in off, no audience), a labelled-only grant and a
 *    member's lineage read are served by the page policy and, since row 32e-b-4, by the fact policy too; a record whose text the
 *    store cannot apply (a labelled-only audience of several identities, an owner lineage read under the opt-in or for an
 *    audience) still refuses with engine_capability_missing. The owner records are the only ones the owner match added.
 *    An audience of several identities is served only to a read that opts in with `audience: true` (readPageSnapshot and the
 *    listFacts* reads, judged by `PrivacyPolicy.audience`), for a plain and a labelled-only audience alike; every other read refuses it.
 *  - Regression: an owner record refused for every page and fact read on a Rust brain; a looser match would serve a
 *    record the store cannot apply and widen what that caller reads.
 *  - Why existing coverage misses it: the engine parity files read each served record end to end but never pin the
 *    records that must keep refusing.
 *  - Seam: none. The translator runs in process under withCallerAccess; no engine is opened.
 */
import { describe, expect, test } from 'bun:test';
import { storeFloorPolicy, storePageTextPolicy, storePrivacyPolicy } from '../src/core/rust-engine/store-members/private-provenance.ts';
import { storeRemoteFloor } from '../src/core/rust-engine/store-members/remote-floor.ts';
import { privateFactFilterForReader, privatePagesFilterForCaller, privateProvenanceFilterUnderPolicy, remoteReadFloorSql, withCallerAccess } from '../src/core/search/private-visibility.ts';

const REMOTE = { hidePrivate: true, restricted: true, applyRemoteReadPolicy: true };
const MEMBER = { ...REMOTE, identity: ['member:alice-example'] };

/** What each translator serves for a record: the page policy and the fact policy (a member's lineage read is served by both since row 32e-b-4; so is the owner's). */
type Served = boolean | { page: boolean; fact: boolean };
const RECORDS: Array<[name: string, record: Record<string, unknown> | null, served: Served]> = [
  ['no record', null, true],
  ['empty record', {}, true],
  ['remote, no member', { ...REMOTE }, true],
  ['remote member', MEMBER, true],
  ['remote member with a private grant', { ...MEMBER, privateReadableSources: ['default'] }, true],
  ['unrestricted remote member', { ...MEMBER, restricted: false }, true],
  ['local owner', { owner: true, hidePrivate: false, restricted: false }, true],
  ['remote owner', { ...REMOTE, identity: ['member:owner-example'], owner: true, ownerReads: true }, true],
  // An audience does not change the page or fact policy text (it narrows other reads), so its text is the member's.
  ['member with an audience', { ...MEMBER, audience: ['member:bob-example'], audienceIdentities: [['member:bob-example']] }, true],
  // A labelled-only grant and a member's lineage read are served as the same record with the grant or the lineage rule.
  ['labelled-only member', { ...MEMBER, labelledOnly: true }, true],
  ['labelled-only member with a lineage read', { ...MEMBER, labelledOnly: true, lineage: true }, true],
  ['member with a lineage read', { ...MEMBER, lineage: true }, true],
  // Not modelled: a labelled-only audience of several identities (the rest of its policy is one test per identity).
  ['labelled-only member with an audience of two', { ...MEMBER, labelledOnly: true, audience: ['member:alice-example', 'member:bob-example'], audienceIdentities: [['member:alice-example'], ['member:bob-example']] }, false],
  // The remote owner's lineage read (GST-2490): served as the owner read rule with the opt-in off and no audience.
  ['remote owner lineage read', { ...REMOTE, identity: ['member:owner-example'], owner: true, ownerReads: true, lineage: true }, true],
  ['remote owner lineage read under the opt-in', { ...REMOTE, identity: ['member:owner-example'], owner: true, ownerReads: true, lineage: true, ownerReadsRestricted: true }, false],
  ['remote owner lineage read for an audience', { ...REMOTE, identity: ['member:owner-example'], owner: true, ownerReads: true, lineage: true, audienceKindMembers: ['bob-example'] }, false],
];

function outcome(run: () => unknown, record: Record<string, unknown> | null): 'served' | 'refused' {
  try {
    record ? withCallerAccess(record as never, run) : run();
    return 'served';
  } catch (error) {
    if ((error as { code?: string }).code === 'engine_capability_missing') return 'refused';
    throw error;
  }
}

describe('the Rust page and fact policy translator under excludePrivate', () => {
  test('serves the no-record, reader, owner, labelled-only and lineage records, and refuses an audience of a labelled-only member', () => {
    const page = Object.fromEntries(RECORDS.map(([name, record]) =>
      [name, outcome(() => storePageTextPolicy('getPage', () => privatePagesFilterForCaller('p'), { callerReaders: true }), record)]));
    const fact = Object.fromEntries(RECORDS.map(([name, record]) =>
      [name, outcome(() => storePrivacyPolicy('listFactsByEntity', true, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true }), record)]));
    const expect_ = (which: 'page' | 'fact'): Record<string, 'served' | 'refused'> => Object.fromEntries(RECORDS.map(([name, , served]): [string, 'served' | 'refused'] =>
      [name, (typeof served === 'boolean' ? served : served[which]) ? 'served' : 'refused']));
    expect({ page, fact }).toEqual({ page: expect_('page'), fact: expect_('fact') });
  });

  test('a family that does not opt in with callerReaders serves only the no-record policy, owners included', () => {
    const page = Object.fromEntries(RECORDS.map(([name, record]) =>
      [name, outcome(() => storePageTextPolicy('getPage', () => privatePagesFilterForCaller('p')), record)]));
    expect(page['no record']).toBe('served');
    expect(page['local owner']).toBe('refused');
    expect(page['remote owner']).toBe('refused');
  });

  test('the remote read floor sends the pending prefixes its text was rendered with, for a labelled-only and an ordinary caller', () => {
    const coverage = [{ source_id: 'default', prefix: 'derived/' }];
    const floor = (record: Record<string, unknown>) => withCallerAccess(record as never, () => storePageTextPolicy('readReflexPages', () => remoteReadFloorSql('p'), { callerReaders: true }));
    const labelled = floor({ ...MEMBER, labelledOnly: true, lineage: true, folderCoverage: coverage, satisfiedRuleIds: ['default:r1'] });
    expect({ coverage: labelled.folderCoverage, record: labelled.callerRecord, terms: labelled.labelledOnly })
      .toEqual({ coverage, record: true, terms: { identity: ['member:alice-example'], satisfiedRuleIds: ['default:r1'], lineage: true, member: 'alice-example' } });
    expect(floor({ ...MEMBER, folderCoverage: coverage }).folderCoverage).toEqual(coverage);
    // No prefix in the record: the plain floor form, which sends none (and never the live pending prefixes of the store).
    expect(floor({ ...MEMBER, labelledOnly: true }).folderCoverage).toBeUndefined();
  });
  test('a lineage read sends the fact policy the lineage flags and the record it was rendered with, in each form (row 32e-b-4)', () => {
    const coverage = [{ source_id: 'default', prefix: 'pend/' }];
    const folders = { satisfiedRuleIds: ['default:r1'], folderCoverage: coverage };
    const first = (record: Record<string, unknown>) => withCallerAccess(record as never, () => storePrivacyPolicy('listFactsByEntity', true, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true }));
    const second = (record: Record<string, unknown>) => withCallerAccess(record as never, () => storePrivacyPolicy('getOntology', true, () => privateFactFilterForReader('facts'), { callerReaders: true }));
    for (const [name, record] of [['ordinary', { ...MEMBER, lineage: true, ...folders }], ['labelled-only', { ...MEMBER, labelledOnly: true, lineage: true, ...folders }]] as const) {
      // The first form's text holds the lineage case; the second form's provenance part is the plain one.
      const one = first(record);
      const two = second(record);
      expect({ name, provenanceLineage: one?.provenanceLineage, ownerRead: one?.ownerRead, callerRecord: one?.callerRecord }).toEqual({ name, provenanceLineage: true, ownerRead: true, callerRecord: true });
      expect({ name, provenanceLineage: two?.provenanceLineage, ownerRead: two?.ownerRead, callerRecord: two?.callerRecord }).toEqual({ name, provenanceLineage: false, ownerRead: true, callerRecord: true });
      // The pending prefixes and satisfied rules of the record are sent, so the store hides what the text hides (a missing field was a leak in row 32e-b-2).
      for (const policy of [one, two]) expect({ name, folders: { satisfiedRuleIds: policy?.satisfiedRuleIds, folderCoverage: policy?.folderCoverage } }).toEqual({ name, folders });
      expect({ name, terms: one?.labelledOnly }).toEqual({ name, terms: 'labelledOnly' in record ? { identity: ['member:alice-example'], satisfiedRuleIds: ['default:r1'], lineage: true, member: 'alice-example' } : undefined });
    }
    // Without lineage the policy carries no lineage flag: the earlier rule stays. The text still renders inside the caller record,
    // so callerRecord is set and the store judges folder state by the record the request captured (row 32e-b-5, G5).
    for (const read of [first, second]) {
      const plain = read({ ...MEMBER, ...folders });
      expect({ provenanceLineage: plain?.provenanceLineage, ownerRead: plain?.ownerRead, callerRecord: plain?.callerRecord }).toEqual({ provenanceLineage: undefined, ownerRead: undefined, callerRecord: true });
    }
  });

  test('a plain audience of two identities refuses every reader-based fact and page policy, and serves the floors that read no identity (row 32e-b-5, fail closed)', () => {
    const audience = { ...REMOTE, identity: [], audience: ['member:alice-example', 'member:bob-example'], audienceIdentities: [['member:alice-example'], ['member:bob-example']], audienceKindMembers: [] };
    const reads: Record<string, () => unknown> = {
      'fact policy (provenance form)': () => storePrivacyPolicy('listFactsSince', true, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true }),
      'fact policy (reader form)': () => storePrivacyPolicy('getOntology', true, () => privateFactFilterForReader('facts'), { callerReaders: true }),
      'page policy': () => storePageTextPolicy('getPage', () => privatePagesFilterForCaller('p'), { callerReaders: true }),
      'provenance floor': () => storeFloorPolicy('listSingleFactMetadata'),
      'remote floor': () => storeRemoteFloor('readForgetTarget'),
    };
    expect(Object.fromEntries(Object.entries(reads).map(([name, run]) => [name, outcome(run, audience)]))).toEqual({
      'fact policy (provenance form)': 'refused', 'fact policy (reader form)': 'refused', 'page policy': 'refused',
      'provenance floor': 'served', 'remote floor': 'served',
    });
  });

  describe('an audience of several identities, for a read that opts in with audience: true (row 32e-b-5)', () => {
    const entries = [['member:alice-example'], ['member:bob-example']];
    const AUDIENCE = { ...REMOTE, identity: [], audience: entries.map(entry => entry[0]), audienceIdentities: entries, audienceKindMembers: [] };
    const reads: Record<string, (opts?: { audience?: boolean }) => Record<string, unknown> | undefined> = {
      'page policy': (opts = {}) => storePageTextPolicy('readPageSnapshot', () => privatePagesFilterForCaller('p'), { callerReaders: true, ...opts }) as never,
      'fact policy (provenance form)': (opts = {}) => storePrivacyPolicy('listFactsSince', true, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true, ...opts }) as never,
      'fact policy (reader form)': (opts = {}) => storePrivacyPolicy('listFactsSince', true, () => privateFactFilterForReader('facts'), { callerReaders: true, ...opts }) as never,
    };
    const served = (record: Record<string, unknown>, opts?: { audience?: boolean }) =>
      Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, outcome(() => read(opts), record)]));
    const all = (value: 'served' | 'refused') => Object.fromEntries(Object.keys(reads).map(name => [name, value]));

    test('serves a plain audience and a labelled-only audience to the opted-in read, and refuses both without the opt-in', () => {
      for (const record of [AUDIENCE, { ...AUDIENCE, labelledOnly: true }]) {
        expect(served(record, { audience: true })).toEqual(all('served'));
        expect(served(record)).toEqual(all('refused'));
        expect(served(record, { audience: false })).toEqual(all('refused'));
      }
    });

    test('sends the store one entry per member of the audience, the empty identity, and the record it was rendered with (no leak)', () => {
      for (const [name, read] of Object.entries(reads)) {
        const policy = withCallerAccess(AUDIENCE as never, () => read({ audience: true }));
        expect({ name, audience: policy?.audience, identity: policy?.identity, callerRecord: policy?.callerRecord, labelledOnly: policy?.labelledOnly })
          .toEqual({ name, audience: entries, identity: [], callerRecord: true, labelledOnly: undefined });
      }
    });

    test('a labelled-only audience carries the union identity and no member, so the store reads no fact for it', () => {
      for (const [name, read] of Object.entries(reads)) {
        const policy = withCallerAccess({ ...AUDIENCE, labelledOnly: true } as never, () => read({ audience: true }));
        expect({ name, audience: policy?.audience, identity: policy?.identity, labelledOnly: policy?.labelledOnly })
          .toEqual({ name, audience: entries, identity: [], labelledOnly: expect.objectContaining({ identity: ['member:alice-example', 'member:bob-example'] }) });
        expect(Object.keys(policy?.labelledOnly as object)).not.toContain('member');
      }
    });

    test('still refuses an audience with an actor or an owner read, and serves the record withCallerAccess normalises (lineage, owner opt-in and audience-kind members are dropped for an audience)', () => {
      expect(served({ ...AUDIENCE, actor: 'member:alice-example' }, { audience: true })).toEqual(all('refused'));
      expect(served({ ...AUDIENCE, owner: true, ownerReads: true }, { audience: true })).toEqual(all('refused'));
      // withCallerAccess turns the lineage read, the owner opt-in and the audience-kind members off for an audience of several, so the
      // text the store is sent is the plain audience's, and the policy it gets does not carry them.
      for (const extra of [{ lineage: true }, { ownerReadsRestricted: true }, { audienceKindMembers: ['carol-example'] }]) {
        for (const read of Object.values(reads)) {
          const policy = withCallerAccess({ ...AUDIENCE, ...extra } as never, () => read({ audience: true }));
          expect({ extra, lineage: policy?.provenanceLineage, ownerRead: policy?.ownerRead, audience: policy?.audience }).toEqual({ extra, lineage: undefined, ownerRead: undefined, audience: entries });
        }
      }
    });

    test('an audience of one is the member itself: served with or without the opt-in, with no audience in the policy', () => {
      const one = { ...REMOTE, identity: ['member:alice-example'], audience: ['member:alice-example'], audienceIdentities: [['member:alice-example']] };
      expect(served(one, { audience: true })).toEqual(all('served'));
      expect(served(one)).toEqual(all('served'));
      for (const read of Object.values(reads)) expect(withCallerAccess(one as never, () => read({ audience: true }))?.audience).toBeUndefined();
    });

    test('a read that opts in with audience: true still refuses an audience of a text the store cannot judge', () => {
      // The text match is the fail-closed proof: a page filter that is not the canonical caller filter for the audience record is refused.
      const odd = () => storePageTextPolicy('readPageSnapshot', () => `${privatePagesFilterForCaller('p')} AND TRUE`, { callerReaders: true, audience: true });
      expect(outcome(odd, AUDIENCE)).toBe('refused');
    });
  });
});
