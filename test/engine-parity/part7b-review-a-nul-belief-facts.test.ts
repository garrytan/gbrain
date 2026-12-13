/**
 * Part 7b review fixes, belief-purge and conversation-fact reads that bind caller text: a text holding a NUL byte is refused with the
 * error the server gives for it (`22021`, `invalid byte sequence for encoding "UTF8": 0x00`), whether or not any row would have matched,
 * and it is read before any cast of a later parameter. Every rejection is compared as `{ code, message }`, never as a code alone.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listFactsByFingerprint', 'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'readKnownFactBeliefKey', 'hasCoverageBeliefEvent',
  'readConversationSlotValueHash', 'findSameClaimFenceRow', 'findOntologyTwin', 'listPurgeTombstoneMatches'] as const;

/** Runs one call: its value, or the rejection as `{ code, message }` (a panic, a typed refusal or a JavaScript runtime error fails the case). */
async function settle<T>(b: ParityBackend, member: (typeof MEMBERS)[number], run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try {
    const value = await run();
    reached.add(`${b}:${member}`);
    return { value };
  } catch (error) {
    const { code } = rejectionOf(error);
    reached.add(`${b}:${member}`);
    return { code, message: error instanceof Error ? error.message : String(error) };
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const NUL_ERROR = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const NUL = '\u0000';
const nulFirst = (out: Record<string, unknown>, clean: readonly string[]) => {
  for (const [key, answer] of Object.entries(out)) {
    if (clean.includes(key)) expect(answer, key).not.toEqual(NUL_ERROR); else expect(answer, key).toEqual(NUL_ERROR);
  }
};

parityTest('listFactsByFingerprint and listTakesByFingerprint refuse a NUL byte in any text they are given, even when no row matches', { methods: ['listFactsByFingerprint', 'listTakesByFingerprint'] }, async (e, b) => {
  const facts = (source: string, hash: string, visibility: string, subject: string) => settle(b, 'listFactsByFingerprint', () => e.listFactsByFingerprint(source, hash, visibility, subject));
  const takes = (source: string, hash: string, subject: string) => settle(b, 'listTakesByFingerprint', () => e.listTakesByFingerprint(source, hash, subject));
  const out = {
    factsClean: await facts('default', 'abc', 'world', '*'),
    factsNulSource: await facts('de' + NUL + 'fault', 'abc', 'world', '*'),
    factsNulHash: await facts('default', 'ab' + NUL, 'world', '*'),
    factsNulVisibility: await facts('default', 'abc', 'wor' + NUL, '*'),
    factsNulSubject: await facts('default', 'abc', 'world', 'people/' + NUL),
    takesClean: await takes('default', 'abc', '*'),
    takesNulSource: await takes('de' + NUL + 'fault', 'abc', '*'),
    takesNulHash: await takes('default', 'ab' + NUL, '*'),
    takesNulSubject: await takes('default', 'abc', 'people/' + NUL),
  };
  expect(out.factsClean).toEqual({ value: [] });
  expect(out.takesClean).toEqual({ value: [] });
  nulFirst(out, ['factsClean', 'takesClean']);
  return out;
});

parityTest('listPagesBySlugsOrIds refuses a NUL byte in the source or in any slug, even when no page matches', { methods: ['listPagesBySlugsOrIds'] }, async (e, b) => {
  const ask = (source: string, slugs: string[], ids: number[]) => settle(b, 'listPagesBySlugsOrIds', () => e.listPagesBySlugsOrIds(source, slugs, ids));
  const out = {
    clean: await ask('default', ['notes/never'], [1]),
    nulSource: await ask('de' + NUL + 'fault', ['notes/never'], [1]),
    nulSlug: await ask('default', ['notes/nul' + NUL], [1]),
    nulSlugAfterClean: await ask('default', ['notes/never', 'notes/nul' + NUL], []),
  };
  expect(out.clean).toEqual({ value: [] });
  nulFirst(out, ['clean']);
  return out;
});

parityTest('readKnownFactBeliefKey refuses a NUL byte in the source or the fingerprint, even when no event has them', { methods: ['readKnownFactBeliefKey'] }, async (e, b) => {
  const ask = (source: string, fingerprint: string) => settle(b, 'readKnownFactBeliefKey', () => e.readKnownFactBeliefKey(source, fingerprint));
  const out = {
    clean: await ask('default', 'abc'),
    nulSource: await ask('de' + NUL + 'fault', 'abc'),
    nulFingerprint: await ask('default', 'ab' + NUL),
  };
  expect(out.clean).toEqual({ value: null });
  nulFirst(out, ['clean']);
  return out;
});

parityTest('hasCoverageBeliefEvent reads the source and the incarnation text before it casts the incarnation', { methods: ['hasCoverageBeliefEvent'] }, async (e, b) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const ask = (source: string, incarnation: string) => settle(b, 'hasCoverageBeliefEvent', () => e.hasCoverageBeliefEvent(source, incarnation));
  const out = {
    clean: await ask('default', id),
    nulSource: await ask('de' + NUL + 'fault', id),
    nulIncarnation: await ask('default', id + NUL),
    nulIncarnationNotUuid: await ask('default', 'not-a-uuid' + NUL),
    nulSourceWithBadUuid: await ask('de' + NUL + 'fault', 'not-a-uuid'),
    badUuidAlone: await ask('default', 'not-a-uuid'),
  };
  expect(out.clean).toEqual({ value: false });
  expect(out.badUuidAlone).toMatchObject({ code: '22P02' });
  nulFirst(out, ['clean', 'badUuidAlone']);
  return out;
});

parityTest('readConversationSlotValueHash refuses a NUL byte in the source, entity or dimension, even when no fact has them', { methods: ['readConversationSlotValueHash'] }, async (e, b) => {
  const at = '2024-01-01T00:00:00.000Z';
  const ask = (source: string, entity: string, dimension: string) => settle(b, 'readConversationSlotValueHash', () => e.readConversationSlotValueHash(source, entity, dimension, at));
  const out = {
    clean: await ask('default', 'people/alice', 'role'),
    nulSource: await ask('de' + NUL + 'fault', 'people/alice', 'role'),
    nulEntity: await ask('default', 'people/al' + NUL, 'role'),
    nulDimension: await ask('default', 'people/alice', 'ro' + NUL),
  };
  expect(out.clean).toEqual({ value: null });
  nulFirst(out, ['clean']);
  return out;
});

parityTest('findSameClaimFenceRow refuses a NUL byte in any of its four texts, and findOntologyTwin in its source or slug, even when no row matches', { methods: ['findSameClaimFenceRow', 'findOntologyTwin'] }, async (e, b) => {
  const claim = (source: string, slug: string, fact: string, from: string | null) => settle(b, 'findSameClaimFenceRow', () => e.findSameClaimFenceRow(source, slug, fact, from));
  const twin = (source: string, slug: string) => settle(b, 'findOntologyTwin', () => e.findOntologyTwin(source, slug, 999_999));
  const out = {
    claimClean: await claim('default', 'people/alice', 'likes tea', 'cli:test'),
    claimCleanNoSource: await claim('default', 'people/alice', 'likes tea', null),
    claimNulSource: await claim('de' + NUL + 'fault', 'people/alice', 'likes tea', 'cli:test'),
    claimNulSlug: await claim('default', 'people/al' + NUL, 'likes tea', 'cli:test'),
    claimNulFact: await claim('default', 'people/alice', 'likes' + NUL, 'cli:test'),
    claimNulFrom: await claim('default', 'people/alice', 'likes tea', 'cli:' + NUL),
    claimNulFactNoSource: await claim('default', 'people/alice', 'likes' + NUL, null),
    twinClean: await twin('default', 'people/alice'),
    twinNulSource: await twin('de' + NUL + 'fault', 'people/alice'),
    twinNulSlug: await twin('default', 'people/al' + NUL),
  };
  expect(out.claimClean).toEqual({ value: null });
  expect(out.claimCleanNoSource).toEqual({ value: null });
  expect(out.twinClean).toEqual({ value: null });
  nulFirst(out, ['claimClean', 'claimCleanNoSource', 'twinClean']);
  return out;
});

parityTest('listPurgeTombstoneMatches refuses a NUL byte in any claim text, even with no row to match', { methods: ['listPurgeTombstoneMatches'] }, async (e, b) => {
  type Claims = Parameters<typeof e.listPurgeTombstoneMatches>[2];
  const base: Claims = { facts: ['one'], visibilities: ['private'], entitySlugs: [null], sources: ['cli:extract-conversation-facts'], validFroms: [null] };
  // `ord` is a bigint on Postgres and a number elsewhere, so a row reads as its numeric position.
  const ask = (claims: Partial<Claims>) => settle(b, 'listPurgeTombstoneMatches', async () =>
    (await e.listPurgeTombstoneMatches('default', 'conversations/nul-claims', { ...base, ...claims })).map(r => ({ ...r, ord: Number(r.ord) })));
  const out = {
    clean: await ask({}),
    nulFact: await ask({ facts: ['o' + NUL + 'ne'] }),
    nulVisibility: await ask({ visibilities: ['pri' + NUL] }),
    nulEntity: await ask({ entitySlugs: ['people/' + NUL] }),
    nulSource: await ask({ sources: ['cli' + NUL] }),
    nulLaterFact: await ask({ facts: ['one', 'two' + NUL], visibilities: ['private', 'private'] }),
  };
  expect(out.clean).toEqual({ value: [{ ord: 1, is_purged: false, is_superseded: false }] });
  nulFirst(out, ['clean']);
  return out;
});
