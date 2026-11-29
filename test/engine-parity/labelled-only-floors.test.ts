/**
 * BrainEngine parity — the remote fact floors for a labelled-only member and for a caller whose record holds a pending folder prefix
 * (row 32e-b-5, items 1 and 4). The floor is `remoteProvenanceFloorSql`: the provenance page judged with no identity, plus (for a
 * labelled-only caller) the labelled-only fact conjunct, plus (inside a caller record) the record's pending prefixes. PGLite, Postgres,
 * the Rust brain and the Rust managed brain must answer the same.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a labelled-only caller reads, through the floor, a fact only on its own member page while that page names it, and, with
 *    access.members_read_lineage on, on a provenance page that names it (a folder rule it meets, or an origin that does). A fact on an
 *    open page, on a page of a rule it does not meet, or derived from one, is never read. A caller whose record names a pending prefix
 *    never reads a fact whose provenance page is under it, in that source only.
 *  - Regression: the Rust store answered none of these (a typed refusal), and a store that dropped the labelled-only conjunct or the
 *    record's coverage would answer a wider set. Each case asserts the exact set on every arm, so a leak (a fact the caller may not
 *    read, present) and a loss (a fact it may read, absent) both fail, and the Rust arm must return that value: a typed refusal ends
 *    the case on an error the harness fails (the members are served).
 *  - Why existing coverage misses it: labelled-only-floor-stops.test.ts judged the answers only as null / string for a few facts; it
 *    held no fact on a page under a rule the caller does not meet, no copy-hiding read, no second source.
 *  - Seam: members through createMember and the typed labelled-only write; the caller record is the one remoteCallerAccess builds.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createMember, createSource, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { rustAccessBrain } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { setMembersReadLineage } from '../../src/core/access/lineage.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { drainProjections } from '../../src/core/page-state/projections.ts';

const { parityTest } = parityArms(testBackends());

const CAROL = 'carol-example';
const DANA = 'dana-example';
const OWN_PAGE = `memory/members/${CAROL}`;
const ENTITY = 'people/open-example';

type Mode = 'off' | 'on';

/** Rules over `raw/` (carol meets it) and `raw2/` (carol does not): raw-only, so a fact on a page under one is not closed by it. */
async function rawRules(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  const rules = [
    { rule_id: 'rule-raw', prefix: 'raw/', readable_by: ['member:alice-example', `member:${CAROL}`, `member:${DANA}`] },
    { rule_id: 'rule-other', prefix: 'raw2/', readable_by: ['member:alice-example', `member:${DANA}`] },
  ];
  await restrictFolder(engine, backend, 'default', 'unused-seed-prefix/', 'pending'); // gives the source its access state
  for (const rule of rules) {
    if (backend === 'rust') {
      await rustAccessBrain(engine).putAccessRule({ source_id: 'default', ...rule, revision: 1, covers_derived: false });
    } else {
      await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', $1, $2, $3::text[], 1, false)`, [rule.rule_id, rule.prefix, rule.readable_by]);
    }
  }
}

const note = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}, type = 'note', sourceId = 'default') =>
  engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `page ${slug}`, timeline: '', frontmatter }, { sourceId });

async function members(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.com' });
  await createMember(engine, backend, { id: CAROL });
  await createMember(engine, backend, { id: DANA });
  await setOwner(engine, 'alice-example');
  await setMemberLabelledOnly(engine, CAROL, true, { remote: false });
}

const LABELS = ['open', 'own', 'raw', 'other', 'atomRaw', 'atomOther'] as const;
type Label = typeof LABELS[number];

/** One world fact per provenance page shape, by label. */
async function seedFloor(engine: BrainEngine, backend: ParityBackend): Promise<Record<Label, number>> {
  await members(engine, backend);
  await rawRules(engine, backend);
  await note(engine, ENTITY, {}, 'person');
  await note(engine, OWN_PAGE, { readable_by: [`member:${CAROL}`] });
  await note(engine, 'open/plain');
  await note(engine, 'raw/origin');
  await note(engine, 'raw2/origin');
  await note(engine, 'ctrl/atom-raw', { visibility: 'world', source_slug: 'raw/origin' }, 'atom');
  await note(engine, 'ctrl/atom-other', { visibility: 'world', source_slug: 'raw2/origin' }, 'atom');
  await drainProjections(engine);
  const on: Record<Label, string> = {
    open: 'open/plain', own: OWN_PAGE, raw: 'raw/origin', other: 'raw2/origin', atomRaw: 'ctrl/atom-raw', atomOther: 'ctrl/atom-other',
  };
  const ids = {} as Record<Label, number>;
  for (const [i, label] of LABELS.entries()) {
    const row = { fact: `zzfloor ${label}`, source_markdown_slug: on[label], row_num: 1 + i, kind: 'fact', visibility: 'world', source: 'test', entity_slug: ENTITY };
    ids[label] = (await engine.insertFacts([row] as never, { source_id: 'default' })).ids[0]!;
  }
  return ids;
}

/** The caller record of a stdio read by `member`, with whatever lineage setting the case has set. */
async function record(engine: BrainEngine, member: string, labelled: boolean): Promise<Record<string, unknown>> {
  const got = await remoteCallerAccess(engine, undefined, [], 'stdio', null, member, true);
  expect(got.labelledOnly === true).toBe(labelled);
  return { ...got };
}

/** Runs `all` with lineage off, then on. */
async function eachMode<T>(engine: BrainEngine, all: (mode: Mode) => Promise<T>): Promise<{ off: T; on: T }> {
  const off = await all('off');
  await setMembersReadLineage(engine, true, { remote: false });
  return { off, on: await all('on') };
}

/** The labels of `ids` whose id `visible` says the caller reads. */
async function readable(ids: Record<string, number>, visible: (id: number, label: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const [label, id] of Object.entries(ids)) if (await visible(id, label)) out.push(label);
  return out;
}

/** A claim placed on `open/plain` under `entity`, and one copy of it on `slug` under the same entity: the id of the first. */
async function claimWithCopy(engine: BrainEngine, label: string, entity: string, slug: string, row: number): Promise<number> {
  const mk = async (page: string, r: number) =>
    (await engine.insertFacts([{ fact: `zzcopy ${label}`, source_markdown_slug: page, row_num: r, kind: 'fact', visibility: 'world', source: 'test', entity_slug: entity }] as never, { source_id: 'default' })).ids[0]!;
  const first = await mk('open/plain', row);
  await mk(slug, row + 1);
  return first;
}

/** The same claim on `slug` under each of `entities` (other than the target's), by label: what readLinkedFactCopies may return. */
async function copiesOf(engine: BrainEngine, claim: string, places: Record<string, { slug: string; entity: string }>, row: number): Promise<{ target: number; byId: Map<number, string> }> {
  const mk = async (slug: string, entity: string, r: number) =>
    (await engine.insertFacts([{ fact: claim, source_markdown_slug: slug, row_num: r, kind: 'fact', visibility: 'world', source: 'test', entity_slug: entity }] as never, { source_id: 'default' })).ids[0]!;
  const target = await mk('open/plain', 'people/copy-target', row);
  const byId = new Map<number, string>();
  let r = row + 1;
  for (const [label, place] of Object.entries(places)) byId.set(await mk(place.slug, place.entity, r++), label);
  return { target, byId };
}

describe('engine parity: the remote fact floors of a labelled-only member and of a caller with a pending prefix (row 32e-b-5)', () => {
  parityTest('a labelled-only member\'s forget tier, forget target and withdrawal claim read only a fact on a provenance page that names it, lineage off and on, on every arm', {
    methods: ['putPage', 'insertFacts', 'readRemoteForgetTier', 'readForgetTarget', 'readFactWithdrawalClaim'], timeout: 240_000,
  }, async (engine, backend) => {
    const ids = await seedFloor(engine, backend);
    const asCarol = async <T>(read: () => Promise<T>) => withCallerAccess(await record(engine, CAROL, true) as never, read);
    const answers = await eachMode(engine, async () => ({
      tier: await readable(ids, id => asCarol(() => engine.readRemoteForgetTier({ factId: id, sourceId: 'default', remoteFloor: true })).then(v => typeof v === 'string')),
      target: await readable(ids, id => asCarol(() => engine.readForgetTarget({ id, sourceId: 'default', worldOnly: true, remoteFloor: true, lock: false, ownPage: null })).then(v => v !== null)),
      claim: await readable(ids, id => asCarol(() => engine.readFactWithdrawalClaim({ id, sourceId: 'default', worldOnly: true, memberPage: null, remoteFloor: true })).then(v => v !== null)),
    }));
    // Lineage off: the member's own page is closed to the plain floor (it names readers), and no other fact is labelled: nothing is read.
    // Lineage on: a fact on a page under the rule carol meets, and on an atom whose origin is under it. Never the open page, nor the
    // rule carol does not meet, nor an atom derived from that one.
    expect(answers.off).toEqual({ tier: [], target: [], claim: [] });
    expect(answers.on).toEqual({ tier: ['raw', 'atomRaw'], target: ['raw', 'atomRaw'], claim: ['raw', 'atomRaw'] });
    return answers;
  });

  parityTest('a labelled-only member\'s single-fact lookup reads only a fact on a provenance page that names it, lineage off and on, on every arm', {
    methods: ['putPage', 'insertFacts', 'findActiveSingleFact'], timeout: 240_000,
  }, async (engine, backend) => {
    await seedFloor(engine, backend);
    const on: Record<Label, string> = {
      open: 'open/plain', own: OWN_PAGE, raw: 'raw/origin', other: 'raw2/origin', atomRaw: 'ctrl/atom-raw', atomOther: 'ctrl/atom-other',
    };
    const find = async (label: Label) => withCallerAccess(await record(engine, CAROL, true) as never, async () =>
      Boolean(await engine.findActiveSingleFact({ sourceId: 'default', entitySlug: ENTITY, visibility: 'world', fact: `zzfloor ${label}`, attributedTo: null, pageSlug: on[label], remoteFloor: true })));
    const answers = await eachMode(engine, async () => {
      const found: string[] = [];
      for (const label of LABELS) if (await find(label)) found.push(label);
      return found;
    });
    expect(answers).toEqual({ off: [], on: ['raw', 'atomRaw'] });
    return answers;
  });

  parityTest('a labelled-only member\'s fact metadata and replacement target reads show only a fact on a provenance page that names it, lineage off and on, on every arm', {
    methods: ['putPage', 'insertFacts', 'listSingleFactMetadata', 'readReplacementTarget'], timeout: 240_000,
  }, async (engine, backend) => {
    const ids = await seedFloor(engine, backend);
    const label = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const asCarol = async <T>(read: () => Promise<T>) => withCallerAccess(await record(engine, CAROL, true) as never, read);
    const answers = await eachMode(engine, async () => ({
      metadata: (await asCarol(() => engine.listSingleFactMetadata({ sourceId: 'default', ids: Object.values(ids), remoteFloor: true }))).map(r => label.get(Number(r.id))!).sort(),
      replacement: await readable(ids, id => asCarol(() => engine.readReplacementTarget({ targetId: id, sourceId: 'default', excludePrivate: true, ownPage: null, lock: false })).then(v => v !== null)),
    }));
    expect(answers.off).toEqual({ metadata: [], replacement: [] });
    expect(answers.on).toEqual({ metadata: ['atomRaw', 'raw'], replacement: ['raw', 'atomRaw'] });
    return answers;
  });

  parityTest('the copies a labelled-only member\'s forget reaches: linked copies on a provenance page that names it, and a hidden copy otherwise, on every arm', {
    methods: ['putPage', 'insertFacts', 'readLinkedFactCopies', 'hasHiddenFactCopy'], timeout: 240_000,
  }, async (engine, backend) => {
    await seedFloor(engine, backend);
    // The claim forgotten sits on an open page; its copies are the same claim on other entities, on each provenance page shape.
    const { target, byId } = await copiesOf(engine, 'zzcopy the same claim', {
      open: { slug: 'open/plain', entity: 'people/copy-open' }, raw: { slug: 'raw/origin', entity: 'people/copy-raw' },
      other: { slug: 'raw2/origin', entity: 'people/copy-other' }, atomRaw: { slug: 'ctrl/atom-raw', entity: 'people/copy-atom-raw' },
    }, 20);
    // hasHiddenFactCopy: one claim per shape, each with a single copy on the same entity. A copy the floor passes is not hidden.
    const claims = {
      open: await claimWithCopy(engine, 'open', 'people/hidden-open', 'open/plain', 40), raw: await claimWithCopy(engine, 'raw', 'people/hidden-raw', 'raw/origin', 42),
      other: await claimWithCopy(engine, 'other', 'people/hidden-other', 'raw2/origin', 44), atomRaw: await claimWithCopy(engine, 'atomRaw', 'people/hidden-atom', 'ctrl/atom-raw', 46),
    };
    const asCarol = async <T>(read: () => Promise<T>) => withCallerAccess(await record(engine, CAROL, true) as never, read);
    const answers = await eachMode(engine, async () => {
      const linked = (await asCarol(() => engine.readLinkedFactCopies({ id: target, sourceId: 'default', worldOnly: true, remoteFloor: true }))).map(c => byId.get(Number(c.id))!).sort();
      const hidden: string[] = [];
      for (const [label, id] of Object.entries(claims)) if (await asCarol(() => engine.hasHiddenFactCopy({ id, sourceId: 'default' }))) hidden.push(label);
      return { linked, hidden };
    });
    // Lineage off: no fact is labelled, so no copy is read and every copy is hidden. On: a copy on the rule carol meets, or an atom of it,
    // is read (and so is not hidden); a copy on an open page, or under the rule it does not meet, is neither read nor reported absent.
    expect(answers).toEqual({
      off: { linked: [], hidden: ['open', 'raw', 'other', 'atomRaw'] },
      on: { linked: ['atomRaw', 'raw'], hidden: ['open', 'other'] },
    });
    return answers;
  });

  parityTest('an ordinary member whose record holds a pending folder prefix reads the forget reads only on pages outside it, in the covered source only, on every arm', {
    methods: ['putPage', 'insertFacts', 'readRemoteForgetTier', 'readForgetTarget', 'readLinkedFactCopies', 'hasHiddenFactCopy', 'findActiveSingleFact'], timeout: 240_000,
  }, async (engine, backend) => {
    await members(engine, backend);
    await createSource(engine, backend, 'team');
    await note(engine, ENTITY, {}, 'person');
    await note(engine, 'open/plain');
    await note(engine, 'pend/plain');
    await note(engine, 'pend/plain', {}, 'note', 'team');
    const put = async (label: string, slug: string, row: number, sourceId = 'default') =>
      (await engine.insertFacts([{ fact: `zzpending ${label}`, source_markdown_slug: slug, row_num: row, kind: 'fact', visibility: 'world', source: 'test', entity_slug: ENTITY }] as never, { source_id: sourceId })).ids[0]!;
    const ids = { open: await put('open', 'open/plain', 1), pending: await put('pending', 'pend/plain', 2), otherSource: await put('otherSource', 'pend/plain', 3, 'team') };
    const where = { open: { source: 'default', slug: 'open/plain' }, pending: { source: 'default', slug: 'pend/plain' }, otherSource: { source: 'team', slug: 'pend/plain' } };
    const { target, byId } = await copiesOf(engine, 'zzpendcopy the same claim', {
      open: { slug: 'open/plain', entity: 'people/pc-open' }, pending: { slug: 'pend/plain', entity: 'people/pc-pending' },
    }, 20);
    const claims = { open: await claimWithCopy(engine, 'popen', 'people/ph-open', 'open/plain', 40), pending: await claimWithCopy(engine, 'ppending', 'people/ph-pending', 'pend/plain', 42) };
    await restrictFolder(engine, backend, 'default', 'pend/', 'pending');
    const asDana = async <T>(read: () => Promise<T>) => {
      const got = await remoteCallerAccess(engine, undefined, [], 'stdio', null, DANA, true);
      expect((got.folderCoverage as unknown[]).length).toBeGreaterThan(0);
      expect(got.labelledOnly).not.toBe(true);
      return withCallerAccess({ ...got } as never, read);
    };
    const answers = await eachMode(engine, async () => {
      const single: string[] = [];
      for (const [label, w] of Object.entries(where)) {
        if (await asDana(() => engine.findActiveSingleFact({ sourceId: w.source, entitySlug: ENTITY, visibility: 'world', fact: `zzpending ${label}`, attributedTo: null, pageSlug: w.slug, remoteFloor: true }))) single.push(label);
      }
      const hidden: string[] = [];
      for (const [label, id] of Object.entries(claims)) if (await asDana(() => engine.hasHiddenFactCopy({ id, sourceId: 'default' }))) hidden.push(label);
      return {
        tier: await readable(ids, (id, label) => asDana(() => engine.readRemoteForgetTier({ factId: id, sourceId: where[label as keyof typeof where].source, remoteFloor: true })).then(v => typeof v === 'string')),
        target: await readable(ids, (id, label) => asDana(() => engine.readForgetTarget({ id, sourceId: where[label as keyof typeof where].source, worldOnly: true, remoteFloor: true, lock: false, ownPage: null })).then(v => v !== null)),
        single,
        linked: (await asDana(() => engine.readLinkedFactCopies({ id: target, sourceId: 'default', worldOnly: true, remoteFloor: true }))).map(c => byId.get(Number(c.id))!).sort(),
        hidden,
      };
    });
    // The fact under the pending prefix of the default source is hidden; the one on an open page, and the one on the same slug in another
    // source (a prefix names its source), are read. A copy under the prefix is hidden from the forget; a copy on an open page is not.
    const read = ['open', 'otherSource'];
    const both = { tier: read, target: read, single: read, linked: ['open'], hidden: ['pending'] };
    expect(answers).toEqual({ off: both, on: both });
    return answers;
  });
  parityTest('a member whose own member page widens the world-only fact check reads a private fact on that page only, never one on another member\'s page or an open page, on every arm', {
    methods: ['putPage', 'insertFacts', 'factReadableUnder'], timeout: 240_000,
  }, async (engine, backend) => {
    await members(engine, backend);
    await note(engine, ENTITY, {}, 'person');
    await note(engine, `memory/members/${DANA}`, { readable_by: [`member:${DANA}`] });
    await note(engine, OWN_PAGE, { readable_by: [`member:${CAROL}`] });
    await note(engine, 'open/plain');
    await drainProjections(engine);
    const put = async (label: string, slug: string, visibility: 'world' | 'private', row: number) =>
      (await engine.insertFacts([{ fact: `zzwiden ${label}`, source_markdown_slug: slug, row_num: row, kind: 'fact', visibility, source: 'test', entity_slug: ENTITY }] as never, { source_id: 'default' })).ids[0]!;
    const ids = {
      worldOpen: await put('worldOpen', 'open/plain', 'world', 1),
      privateOpen: await put('privateOpen', 'open/plain', 'private', 2),
      privateOwnDana: await put('privateOwnDana', `memory/members/${DANA}`, 'private', 3),
      privateOwnCarol: await put('privateOwnCarol', OWN_PAGE, 'private', 4),
      worldOwnDana: await put('worldOwnDana', `memory/members/${DANA}`, 'world', 5),
    };
    const asMember = async <T>(member: string, labelled: boolean, read: () => Promise<T>) => withCallerAccess(await record(engine, member, labelled) as never, read);
    const answers = await eachMode(engine, async () => {
      const readableBy = async (member: string, labelled: boolean, excludePrivate: boolean) =>
        readable(ids, id => asMember(member, labelled, () => engine.factReadableUnder({ id, sourceId: 'default', anyVisibility: false, eligibility: undefined, excludePrivate })));
      return {
        danaPlain: await readableBy(DANA, false, false), danaFloor: await readableBy(DANA, false, true),
        carolPlain: await readableBy(CAROL, true, false), carolFloor: await readableBy(CAROL, true, true),
      };
    });
    // Dana reads the world fact on an open page and, through her own member page, the private fact on it (and the world one on it); never
    // the private fact on an open page or on carol's page. Carol, labelled-only: with no page policy she reads what the widened list
    // admits (the world fact on an open page, her own page's private fact); under the policy only the fact on her own page, since a
    // fact on an open page is not one she is labelled on. The private fact on dana's page is never hers.
    const dana = ['worldOpen', 'privateOwnDana', 'worldOwnDana'];
    const carol = { plain: ['worldOpen', 'privateOwnCarol', 'worldOwnDana'], floor: ['privateOwnCarol'] };
    const both = { danaPlain: dana, danaFloor: dana, carolPlain: carol.plain, carolFloor: carol.floor };
    expect(answers).toEqual({ off: both, on: both });
    return answers;
  });
  // A request captures the caller's folder rules and pending prefixes once (remoteCallerAccess). A narrowing that becomes pending after
  // that capture is judged by the captured record on PGLite and Postgres (its coverage, empty here), so the member's own page still
  // widens the world-only check to its private fact; a record captured after the narrowing holds the prefix and hides it on every engine.
  // The same captured record never reads another member's private fact, and a caller bound to no member reads neither (row 32e-b-5, G5).
  parityTest('a member\'s own private fact passes the widened world-only check under the record captured before a folder narrowing became pending, and fails under one captured after', {
    methods: ['putPage', 'insertFacts', 'factReadableUnder'], timeout: 240_000,
  }, async (engine, backend) => {
    await members(engine, backend);
    await note(engine, ENTITY, {}, 'person');
    await note(engine, `memory/members/${DANA}`, { readable_by: [`member:${DANA}`] });
    await note(engine, OWN_PAGE, { readable_by: [`member:${CAROL}`] });
    await note(engine, 'memory/members/open-note');
    await drainProjections(engine);
    const put = async (label: string, slug: string, row: number, visibility = 'private') =>
      (await engine.insertFacts([{ fact: `zzcaptured ${label}`, source_markdown_slug: slug, row_num: row, kind: 'fact', visibility, source: 'test', entity_slug: ENTITY }] as never, { source_id: 'default' })).ids[0]!;
    // `openUnder`: a world fact on a page with no readers under the prefix that becomes pending; the captured record decides it too.
    const ids = { own: await put('own', `memory/members/${DANA}`, 1), otherMember: await put('otherMember', OWN_PAGE, 2), openUnder: await put('openUnder', 'memory/members/open-note', 3, 'world') };
    const check = async (rec: Record<string, unknown>, excludePrivate: boolean): Promise<unknown> => {
      const out: Record<string, unknown> = {};
      for (const [label, id] of Object.entries(ids)) {
        try { out[label] = await withCallerAccess(rec as never, () => engine.factReadableUnder({ id, sourceId: 'default', anyVisibility: false, eligibility: undefined, excludePrivate })); }
        catch (e) {
          if ((e as { code?: string } | null)?.code !== 'engine_capability_missing') throw e;
          out[label] = { refused: 'engine_capability_missing' };
        }
      }
      return out;
    };
    // A caller bound to no member: an HTTP request with no token, on a brain whose sources name readers.
    const unbound = async () => ({ ...await remoteCallerAccess(engine, undefined, [], 'http', null, undefined, true) });
    const before = await record(engine, DANA, false);
    const nobodyBefore = await unbound();
    for (const r of [before, nobodyBefore]) {
      expect({ satisfied: [...((r.satisfiedRuleIds as string[] | undefined) ?? [])], coverage: [...((r.folderCoverage as unknown[] | undefined) ?? [])] }).toEqual({ satisfied: [], coverage: [] });
    }
    expect((nobodyBefore.identity as string[] | undefined ?? []).some(p => p.startsWith('member:'))).toBe(false);
    await restrictFolder(engine, backend, 'default', 'memory/members/', 'pending');
    const after = await record(engine, DANA, false);
    const both = async (rec: Record<string, unknown>) => ({ plain: await check(rec, false), floor: await check(rec, true) });
    const out = {
      capturedBefore: await both(before),
      capturedAfter: await both(after),
      unboundBefore: await both(nobodyBefore),
      unboundAfter: await both(await unbound()),
    };
    // The plain check has no folder test, so the open page under the prefix stays readable; the floor hides it once the record holds
    // the prefix. The own page and the open page follow the record that was captured, never the live pending prefix.
    const own = { own: true, otherMember: false, openUnder: true };
    const covered = { own: false, otherMember: false, openUnder: false };
    const plainCovered = { ...covered, openUnder: true };
    const unboundOpen = { own: false, otherMember: false, openUnder: true };
    expect(out).toEqual({
      capturedBefore: { plain: own, floor: own },
      capturedAfter: { plain: plainCovered, floor: covered },
      unboundBefore: { plain: unboundOpen, floor: unboundOpen },
      unboundAfter: { plain: unboundOpen, floor: covered },
    });
    return out;
  });
  parityTest('as_of reads an edition of a page a labelled-only member may read when the edition names it or its live page is labelled for it, and never one of a page it is not labelled on, lineage off and on, on every arm', {
    methods: ['putPage', 'createVersion', 'getPage', 'pickValidTimeEdition'], timeout: 240_000,
  }, async (engine, backend) => {
    await members(engine, backend);
    await rawRules(engine, backend);
    // The January edition of each page is the version row; the live page carries the June one. The live page of `named` is open and the
    // January edition names carol; `ruled` lives under raw/ (a rule carol meets), `unruled` under raw2/ (one she does not), and `other`
    // under raw/ with a January edition that names dana alone.
    const pages = {
      named: { slug: 'vt/named', january: { readable_by: [CAROL] } },
      ruled: { slug: 'raw/vt-ed', january: {} },
      unruled: { slug: 'raw2/vt-ed', january: {} },
      other: { slug: 'raw/vt-other', january: { readable_by: [DANA] } },
    };
    const ids = {} as Record<keyof typeof pages, number>;
    for (const [label, p] of Object.entries(pages) as Array<[keyof typeof pages, typeof pages[keyof typeof pages]]>) {
      const edition = (month: string, frontmatter: Record<string, unknown>) =>
        ({ type: 'note' as const, title: 'VT', compiled_truth: `${label} ${month}`, timeline: '', frontmatter: { valid_from: month, ...frontmatter } });
      await engine.putPage(p.slug, edition('2026-01-01', p.january), { sourceId: 'default' });
      await engine.createVersion(p.slug, { sourceId: 'default' });
      await engine.putPage(p.slug, edition('2026-06-01', {}), { sourceId: 'default' });
      ids[label] = (await engine.getPage(p.slug, { sourceId: 'default' }))!.id;
    }
    await drainProjections(engine);
    const pick = async (pageId: number, asOf: string) => {
      const got = await withCallerAccess(await record(engine, CAROL, true) as never, () => engine.pickValidTimeEdition({ pageId, asOf, excludePrivate: true, pinOrd: null, inlineMaxBytes: 1_000_000 }));
      return got ? `${got.valid_from}:${got.visible ? 'visible' : 'hidden'}` : null;
    };
    const answers = await eachMode(engine, async () => {
      const out = {} as Record<string, { february: string | null; july: string | null }>;
      for (const [label, id] of Object.entries(ids)) out[label] = { february: await pick(id, '2026-02-01'), july: await pick(id, '2026-07-01') };
      return out;
    });
    // The January edition is read when it names carol or its live page is labelled for her (a rule she meets); never when it names
    // another reader alone, and never of a page under a rule she does not meet. The June edition is the live page: read on a page under
    // a rule she meets, never on an open page or under the rule she does not meet.
    const both = {
      named: { february: '2026-01-01:visible', july: '2026-06-01:hidden' },
      ruled: { february: '2026-01-01:visible', july: '2026-06-01:visible' },
      unruled: { february: '2026-01-01:hidden', july: '2026-06-01:hidden' },
      other: { february: '2026-01-01:hidden', july: '2026-06-01:visible' },
    };
    expect(answers).toEqual({ off: both, on: both });
    return answers;
  });
});
