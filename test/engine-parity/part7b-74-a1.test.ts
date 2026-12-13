/**
 * Part 7b (7.4, group a1) parity: the repair previews of agent-session-facts, captured-facts and facts-rehome.
 * Each case owns a positive effect and a control, reached through the public BrainEngine surface only, and an
 * unexpected `engine_capability_missing` fails the case on every arm (including setup and transaction paths).
 */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listAgentSessionTakeCandidates', 'listCapturedFactsForClassification', 'listExpiredFactIds', 'listFenceRewriteRows',
  'listInactiveTakeIds', 'listOtherAttributedFactIds', 'listSessionFactTwins', 'listSessionFactsForClassification', 'listSettledSessionFacts',
  'readEntityRehomeState', 'listPagelessEntityFacts', 'readRepairBrainId'] as const;
type Member = typeof MEMBERS[number];

/** Runs a body and records that this arm reached each named member; a capability refusal anywhere in it is a failure. */
async function strict<T>(backend: string, members: readonly Member[], body: () => Promise<T>): Promise<T> {
  try {
    const result = await body();
    for (const member of members) reached.add(`${backend}:${member}`);
    return result;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${members.join('+')}: typed refusal is a parity failure`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const SRC = 'default';
const LANES = ['lane-a', 'lane-b'];
const factRow = (text: string, extra: Partial<NewFact> = {}): NewFact =>
  ({ fact: text, entity_slug: 'people/a1', source: 'lane-a', kind: 'fact', visibility: 'private', attributed_to: 'user', ...extra });
/** A fenced fact row (it carries a row number and its page slug). */
const fenced = (text: string, rowNum: number, extra: Partial<NewFact> = {}) =>
  ({ ...factRow(text, extra), row_num: rowNum, source_markdown_slug: 'notes/a1-page' });
/** Inserts database-only facts in order and answers their ids by label. */
async function seed(e: BrainEngine, rows: Record<string, NewFact>): Promise<Record<string, number>> {
  const ids: Record<string, number> = {};
  for (const [label, row] of Object.entries(rows)) {
    const { id, status } = await e.insertFact(row, { source_id: SRC });
    expect(status, label).toBe('inserted');
    ids[label] = id;
  }
  return ids;
}
const labelOf = (ids: Record<string, number>) => (id: number | string) => Object.entries(ids).find(([, v]) => v === Number(id))?.[0] ?? `unknown:${id}`;
const sorted = (values: readonly (string | null)[] | null | undefined) => [...(values ?? [])].sort();

parityTest('listSessionFactsForClassification lists active user-or-unattributed lane facts by id, and only the named ids', { methods: ['insertFact', 'expireFact', 'listSessionFactsForClassification'] },
  async (e, b) => strict(b, ['listSessionFactsForClassification'], async () => {
    const ids = await seed(e, {
      user: factRow('A1 user fact', { source_session: 's1', context: 'c1' }),
      unattributed: factRow('A1 unattributed fact', { attributed_to: null, source: 'lane-b' }),
      other: factRow('A1 other fact', { attributed_to: 'other' }), // control: already re-attributed
      expired: factRow('A1 expired fact'), // control: expired below
      offLane: factRow('A1 off-lane fact', { source: 'manual' }), // control: not a capture lane
    });
    await e.expireFact(ids.expired!);
    const name = labelOf(ids);
    const all = await e.listSessionFactsForClassification([SRC], LANES, null);
    const named = await e.listSessionFactsForClassification([SRC], LANES, [ids.unattributed!, ids.other!]);
    const none = await e.listSessionFactsForClassification(['no-such-source'], LANES, null);
    expect(all.map(r => name(r.id))).toEqual(['user', 'unattributed']);
    expect(named.map(r => name(r.id))).toEqual(['unattributed']);
    expect(none).toEqual([]);
    const shape = (r: (typeof all)[number]) => ({ id: name(r.id), source_id: r.source_id, source_session: r.source_session, fact: r.fact, visibility: r.visibility,
      entity_slug: r.entity_slug, row_num: r.row_num, source_markdown_slug: r.source_markdown_slug, attributed_to: r.attributed_to, context: r.context });
    return { all: all.map(shape), named: named.map(shape), none };
  }));

parityTest('listSessionFactTwins reports the owner twin outside the lanes and the sessions of the lane twins', { methods: ['insertFact', 'insertFacts', 'listSessionFactTwins'] },
  async (e, b) => strict(b, ['listSessionFactTwins'], async () => {
    const ids = await seed(e, {
      withOwner: factRow('A1 said twice', { source_session: 's1', entity_slug: 'people/a1-owner' }),
      owner: factRow('A1 said twice', { source: 'manual', entity_slug: 'people/a1-owner', attributed_to: null }),
      laneOnly: factRow('A1 lane only', { source_session: 's1', entity_slug: 'people/a1-lane' }),
      alone: factRow('A1 alone', { source_session: 's1', entity_slug: 'people/a1-alone' }), // control: no twin at all
    });
    // The lane twin of `laneOnly` is a fenced copy in another session, plus one with no session ('' in the answer).
    const twin = await e.insertFacts([fenced('A1 lane only', 1, { source_session: 's2', entity_slug: 'people/a1-lane' }),
      fenced('A1 lane only', 2, { source: 'lane-b', source_session: null, entity_slug: 'people/a1-lane' })], { source_id: SRC });
    const name = labelOf(ids);
    const rows = await e.listSessionFactTwins([ids.withOwner!, ids.laneOnly!, ids.alone!], LANES);
    const byLabel = Object.fromEntries(rows.map(r => [name(r.id), { owner_twin: r.owner_twin, twin_sessions: sorted(r.twin_sessions) }]));
    expect(byLabel.withOwner).toEqual({ owner_twin: true, twin_sessions: [] });
    expect(byLabel.laneOnly).toEqual({ owner_twin: false, twin_sessions: ['', 's2'] });
    expect(byLabel.alone).toEqual({ owner_twin: false, twin_sessions: [] });
    expect(twin.inserted).toBe(2);
    expect(await e.listSessionFactTwins([], LANES)).toEqual([]);
    return { byLabel };
  }));

parityTest('listCapturedFactsForClassification carries each fact\'s fingerprint and whether a legitimate twin exists', { methods: ['insertFact', 'listCapturedFactsForClassification'] },
  async (e, b) => strict(b, ['listCapturedFactsForClassification'], async () => {
    const ids = await seed(e, {
      twinned: factRow('A1 captured twice', { entity_slug: 'people/a1-cap' }),
      legit: factRow('A1 captured twice', { source: 'manual', entity_slug: 'people/a1-cap' }), // the legitimate twin (other lane, same visibility and entity)
      single: factRow('A1 captured once', { entity_slug: 'people/a1-cap' }), // control
      otherLane: factRow('A1 off-lane', { source: 'manual' }), // control: not listed
    });
    const name = labelOf(ids);
    const all = await e.listCapturedFactsForClassification([SRC], LANES, null);
    const named = await e.listCapturedFactsForClassification([SRC], LANES, [ids.single!]);
    expect(all.map(r => [name(r.id), r.legit_twin])).toEqual([['twinned', true], ['single', false]]);
    expect(named.map(r => name(r.id))).toEqual(['single']);
    expect(all[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(all[0]!.fingerprint).not.toBe(all[1]!.fingerprint);
    const shape = (r: (typeof all)[number]) => ({ id: name(r.id), source_id: r.source_id, source: r.source, source_session: r.source_session, fact: r.fact,
      visibility: r.visibility, entity_slug: r.entity_slug, row_num: r.row_num, source_markdown_slug: r.source_markdown_slug, fingerprint: r.fingerprint, legit_twin: r.legit_twin });
    return { all: all.map(shape), named: named.map(shape) };
  }));

parityTest('listSettledSessionFacts and listOtherAttributedFactIds answer the named facts that read back as other', { methods: ['insertFact', 'expireFact', 'listSettledSessionFacts', 'listOtherAttributedFactIds'] },
  async (e, b) => strict(b, ['listSettledSessionFacts', 'listOtherAttributedFactIds'], async () => {
    const ids = await seed(e, {
      settled: factRow('A1 settled', { attributed_to: 'other', context: 'speaker: a1' }),
      noContext: factRow('A1 settled quietly', { attributed_to: 'other' }),
      user: factRow('A1 still user'), // control
      expired: factRow('A1 expired other', { attributed_to: 'other' }), // control for the settled read (expired), still `other` for the id read
    });
    await e.expireFact(ids.expired!);
    const name = labelOf(ids);
    const named = Object.values(ids);
    const settled = await e.listSettledSessionFacts(SRC, named);
    const other = await e.listOtherAttributedFactIds(SRC, named);
    expect(settled.map(r => [name(r.id), r.context]).sort()).toEqual([['noContext', null], ['settled', 'speaker: a1']]);
    expect(other.map(r => name(r.id)).sort()).toEqual(['expired', 'noContext', 'settled']);
    expect(await e.listSettledSessionFacts(SRC, [])).toEqual([]);
    expect(await e.listOtherAttributedFactIds(SRC, [])).toEqual([]);
    expect(await e.listOtherAttributedFactIds('no-such-source', named)).toEqual([]);
    return { settled: settled.map(r => [name(r.id), r.context]).sort(), other: other.map(r => name(r.id)).sort() };
  }));

parityTest('listFenceRewriteRows and listExpiredFactIds read the claim and row number, and the facts that read back expired', { methods: ['insertFacts', 'expireFact', 'listFenceRewriteRows', 'listExpiredFactIds'] },
  async (e, b) => strict(b, ['listFenceRewriteRows', 'listExpiredFactIds'], async () => {
    const { ids: [one, two, three] } = await e.insertFacts([fenced('A1 row one', 1), fenced('A1 row two', 2), fenced('A1 row three', 3)], { source_id: SRC });
    await e.expireFact(two!);
    const rows = await e.listFenceRewriteRows(SRC, [one!, two!, three!]);
    const expired = await e.listExpiredFactIds(SRC, [one!, two!, three!]);
    expect(rows.map(r => [Number(r.id), r.fact, r.row_num])).toEqual([[one!, 'A1 row one', 1], [three!, 'A1 row three', 3]].sort((x, y) => Number(x[0]) - Number(y[0])));
    expect(expired.map(r => Number(r.id))).toEqual([two!]);
    expect(await e.listFenceRewriteRows(SRC, [])).toEqual([]);
    expect(await e.listExpiredFactIds(SRC, [one!])).toEqual([]); // control: an unexpired fact
    expect(await e.listExpiredFactIds('no-such-source', [two!])).toEqual([]);
    return { rows: rows.map(r => [r.fact, r.row_num]), expired: expired.length };
  }));

parityTest('listAgentSessionTakeCandidates lists the open self fact takes with their consolidated facts, and listInactiveTakeIds the retired ones', { methods: ['insertFact', 'putPage', 'transaction', 'addTakesBatch', 'listTakes', 'consolidateFact', 'listAgentSessionTakeCandidates', 'listInactiveTakeIds'] },
  async (e, b) => strict(b, ['listAgentSessionTakeCandidates', 'listInactiveTakeIds'], async () => {
    const page = await e.putPage('notes/a1-takes', { type: 'note', title: 'a1 takes', compiled_truth: 'body', timeline: '' });
    const ids = await seed(e, {
      noted: factRow('A1 noted fact', { attributed_to: 'other', context: 'speaker: a1 MARK' }),
      user: factRow('A1 user take fact'),
      userTwo: factRow('A1 second user fact'),
      stray: factRow('A1 stray fact', { attributed_to: 'other' }),
    });
    // The read leaves out a take created more than one second before its first consolidation (master's rule). One
    // transaction gives the takes and their consolidations the same now() on every arm, so a slow runner cannot drop one.
    const takes = await e.transaction(async tx => {
      await tx.addTakesBatch([
        { page_id: Number(page.id), row_num: 1, claim: 'noted take', kind: 'fact', holder: 'self' },
        { page_id: Number(page.id), row_num: 2, claim: 'user take', kind: 'fact', holder: 'self' },
        { page_id: Number(page.id), row_num: 3, claim: 'someone else', kind: 'fact', holder: 'people/a1' }, // control: not a self take
        { page_id: Number(page.id), row_num: 4, claim: 'retired take', kind: 'fact', holder: 'self', active: false }, // control for candidates; the inactive read answers it
      ]);
      const rows = [...await tx.listTakes({ page_id: Number(page.id) }), ...await tx.listTakes({ page_id: Number(page.id), active: false })];
      const id = (rowNum: number) => rows.find(t => t.row_num === rowNum)!.id;
      await tx.consolidateFact(ids.noted!, id(1));
      await tx.consolidateFact(ids.user!, id(2));
      await tx.consolidateFact(ids.userTwo!, id(2));
      await tx.consolidateFact(ids.stray!, id(3));
      return rows;
    });
    const take = (rowNum: number) => takes.find(t => t.row_num === rowNum)!.id;
    const name = labelOf(ids);
    const all = await e.listAgentSessionTakeCandidates([SRC], null, 'MARK');
    const named = await e.listAgentSessionTakeCandidates([SRC], [take(2)], 'MARK');
    const unmarked = await e.listAgentSessionTakeCandidates([SRC], null, 'NOT-THERE');
    expect(all.map(r => [r.row_num, r.claim, r.noted])).toEqual([[1, 'noted take', true], [2, 'user take', false]]);
    expect(named.map(r => r.row_num)).toEqual([2]);
    expect(unmarked.find(r => Number(r.row_num) === 1)?.noted).toBe(false);
    expect(await e.listAgentSessionTakeCandidates(['no-such-source'], null, 'MARK')).toEqual([]);
    expect(await e.listAgentSessionTakeCandidates([], null, 'MARK')).toEqual([]);
    const shape = (r: (typeof all)[number]) => ({ source_id: r.source_id, slug: r.slug, row_num: Number(r.row_num), claim: r.claim,
      fact_ids: r.fact_ids.map(i => name(i)), user_fact_ids: r.user_fact_ids.map(i => name(i)), noted: r.noted });
    const inactive = await e.listInactiveTakeIds([take(1), take(2), take(4)]);
    expect(inactive.map(r => Number(r.id))).toEqual([take(4)]);
    expect(await e.listInactiveTakeIds([])).toEqual([]);
    return { all: all.map(shape), named: named.map(shape), unmarked: unmarked.map(shape), inactive: inactive.length };
  }));

// Master's rule (src/core/repair/agent-session-facts.ts): a take created more than one second before its first
// consolidation is not a candidate. The times are set exactly through executeRaw, so no case waits on the clock. The
// Rust arm has no SQL dialect and stops on the raw_sql refusal; its store tests pin the same rule on a set clock
// (rust/crates/gbrain-store/src/facts/session_take_window_tests.rs).
parityTest('listAgentSessionTakeCandidates leaves out a take created more than one second before its first consolidation', { methods: ['insertFact', 'putPage', 'addTakesBatch', 'listTakes', 'consolidateFact', 'executeRaw', 'listAgentSessionTakeCandidates'], requires: 'raw_sql' },
  async (e) => {
    const page = await e.putPage('notes/a1-window', { type: 'note', title: 'a1 window', compiled_truth: 'body', timeline: '' });
    const claims = ['same instant', 'one second later', 'one microsecond too late', 'first in time, second much later'];
    await e.addTakesBatch(claims.map((claim, i) => ({ page_id: Number(page.id), row_num: i + 1, claim, kind: 'fact', holder: 'self' })));
    const takes = await e.listTakes({ page_id: Number(page.id) });
    const take = (rowNum: number) => takes.find(t => t.row_num === rowNum)!.id;
    // Each fact consolidates into a take this long after the take was created.
    const after: Array<[string, number, string]> = [['A1 window same', 1, '0'], ['A1 window second', 2, '1 second'],
      ['A1 window late', 3, '1.000001 seconds'], ['A1 window first', 4, '1 second'], ['A1 window later', 4, '60 seconds']];
    await e.executeRaw("UPDATE takes SET created_at = '2026-01-01 00:00:00+00'::timestamptz WHERE page_id = $1", [Number(page.id)]);
    for (const [text, rowNum, gap] of after) {
      const { id } = await e.insertFact(factRow(text), { source_id: SRC });
      await e.consolidateFact(id, take(rowNum));
      await e.executeRaw("UPDATE facts SET consolidated_at = '2026-01-01 00:00:00+00'::timestamptz + $1::interval WHERE id = $2", [gap, id]);
    }
    const rows = await e.listAgentSessionTakeCandidates([SRC], null, 'MARK');
    expect(rows.map(r => [Number(r.row_num), r.claim])).toEqual([[1, 'same instant'], [2, 'one second later'], [4, 'first in time, second much later']]);
    return rows.map(r => [Number(r.row_num), r.claim, r.user_fact_ids.length]);
  });

parityTest('listPagelessEntityFacts groups the facts no live page answers for, and readEntityRehomeState reads both pages and the movable ids', { methods: ['insertFact', 'insertFacts', 'putPage', 'listPagelessEntityFacts', 'readEntityRehomeState', 'transaction'] },
  async (e, b) => strict(b, ['listPagelessEntityFacts', 'readEntityRehomeState'], async () => {
    await e.putPage('people/a1-real', { type: 'person', title: 'real', compiled_truth: 'real', timeline: '' });
    await e.putPage('people/a1-held', { type: 'person', title: 'held', compiled_truth: 'held', timeline: '' });
    const ids = await seed(e, {
      ghostOne: factRow('A1 ghost one', { entity_slug: 'people/a1-ghost' }),
      ghostTwo: factRow('A1 ghost two', { entity_slug: 'people/a1-ghost' }),
      held: factRow('A1 held', { entity_slug: 'people/a1-held' }), // control: its page is live
      noEntity: factRow('A1 no entity', { entity_slug: null }), // control: no entity slug
    });
    const { ids: [fencedGhost] } = await e.insertFacts([fenced('A1 ghost fenced', 1, { entity_slug: 'people/a1-ghost' }),
      { ...fenced('A1 fence-owned', 2, { entity_slug: 'people/a1-fence-owned' }) }], { source_id: SRC });
    const name = labelOf(ids);
    const rows = await e.listPagelessEntityFacts([SRC]);
    expect(rows.map(r => r.slug)).toEqual(['people/a1-fence-owned', 'people/a1-ghost']);
    expect(rows.find(r => r.slug === 'people/a1-ghost')!.ids!.map(name)).toEqual(['ghostOne', 'ghostTwo']);
    expect(rows.find(r => r.slug === 'people/a1-ghost')!.fenced).toBeDefined();
    expect(Number(rows.find(r => r.slug === 'people/a1-ghost')!.fenced)).toBe(1);
    expect(rows.find(r => r.slug === 'people/a1-fence-owned')!.ids).toBeNull();
    expect(await e.listPagelessEntityFacts(['no-such-source'])).toEqual([]);
    const moved = await e.readEntityRehomeState(SRC, 'people/a1-ghost', 'people/a1-real');
    const inTx = await e.transaction(tx => tx.readEntityRehomeState(SRC, 'people/a1-ghost', 'people/a1-real'));
    const live = await e.readEntityRehomeState(SRC, 'people/a1-held', 'people/a1-real');
    const nothing = await e.readEntityRehomeState(SRC, 'people/a1-nobody', 'people/a1-missing');
    expect(moved!.from_live).toBe(false);
    expect(moved!.to_live).toBe(true);
    expect(moved!.ids!.map(name)).toEqual(['ghostOne', 'ghostTwo']);
    expect(inTx).toEqual(moved);
    expect(live!.from_live).toBe(true);
    expect(live!.ids!.map(name)).toEqual(['held']);
    expect(nothing).toEqual({ from_live: false, to_live: false, ids: null });
    expect(fencedGhost).toBeGreaterThan(0);
    const shape = (r: (typeof rows)[number]) => ({ source_id: r.source_id, slug: r.slug, ids: r.ids?.map(name) ?? null, fenced: Number(r.fenced) });
    const state = (r: NonNullable<typeof moved>) => ({ from_live: r.from_live, to_live: r.to_live, ids: r.ids?.map(name) ?? null });
    return { rows: rows.map(shape), moved: state(moved!), inTx: state(inTx!), live: state(live!), nothing };
  }));

parityTest('readRepairBrainId answers the brain id the preview hash binds, the same one every time', { methods: ['readRepairBrainId'] },
  async (e, b) => strict(b, ['readRepairBrainId'], async () => {
    const id = await e.readRepairBrainId();
    expect(typeof id).toBe('string');
    expect(id).not.toBe('');
    expect(await e.readRepairBrainId()).toBe(id);
    return { present: id !== null };
  }));

/** A value, or the rejection as `{ code, message }`: the SQL arms bind `String(n)` to a `bigint[]` and Postgres reads those digits. */
async function settled<T>(run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try { return { value: await run() }; }
  catch (error) { return { ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) }; }
}

const BIGINT_RANGE = (text: string) => ({ code: '22003', message: `value "${text}" is out of range for type bigint` });
const BIGINT_SYNTAX = (text: string) => ({ code: '22P02', message: `invalid input syntax for type bigint: "${text}"` });

parityTest('a fact or take id list binds as bigint[]: 2**53 and 2**62 read as ids that match nothing, a fraction and a value past int8 fail as the SQL cast does',
  { methods: ['listSessionFactsForClassification', 'listSessionFactTwins', 'listAgentSessionTakeCandidates', 'listSettledSessionFacts', 'listFenceRewriteRows', 'listOtherAttributedFactIds', 'listInactiveTakeIds', 'listExpiredFactIds', 'listCapturedFactsForClassification'] },
  async (e, b) => strict(b, ['listSessionFactsForClassification', 'listSessionFactTwins', 'listAgentSessionTakeCandidates', 'listSettledSessionFacts', 'listFenceRewriteRows', 'listOtherAttributedFactIds', 'listInactiveTakeIds', 'listExpiredFactIds', 'listCapturedFactsForClassification'], async () => {
    const reads = (ids: number[]) => ({
      session: () => e.listSessionFactsForClassification([SRC], LANES, ids),
      twins: () => e.listSessionFactTwins(ids, LANES),
      takes: () => e.listAgentSessionTakeCandidates([SRC], ids, 'MARK'),
      settled: () => e.listSettledSessionFacts(SRC, ids),
      rewrite: () => e.listFenceRewriteRows(SRC, ids),
      other: () => e.listOtherAttributedFactIds(SRC, ids),
      inactive: () => e.listInactiveTakeIds(ids),
      expired: () => e.listExpiredFactIds(SRC, ids),
      captured: () => e.listCapturedFactsForClassification([SRC], LANES, ids),
    });
    const names = Object.keys(reads([]));
    const answers = async (ids: number[]): Promise<Record<string, unknown>> => Object.fromEntries(await Promise.all(Object.entries(reads(ids)).map(async ([name, run]) => [name, await settled(run)] as const)));
    const out = { edge: await answers([2 ** 53]), large: await answers([2 ** 62]), fraction: await answers([1.5]), past: await answers([2 ** 64]) };
    const all = (answer: unknown) => Object.fromEntries(names.map(name => [name, answer]));
    expect(out.edge).toEqual(all({ value: [] }));
    expect(out.large).toEqual(all({ value: [] }));
    expect(out.fraction).toEqual(all(BIGINT_SYNTAX('1.5')));
    expect(out.past).toEqual(all(BIGINT_RANGE('18446744073709552000')));
    return out;
  }));
