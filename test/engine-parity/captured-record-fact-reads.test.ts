/**
 * BrainEngine parity — every fact read that applies the private-provenance policy (storePrivacyPolicy) or the widened
 * world-only visibility list (storeVisibility), under the caller record a request captured, when a folder prefix becomes
 * pending AFTER the capture (row 32e-b-5, the captured-record sweep).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a request captures the caller's folder rules and pending prefixes once (remoteCallerAccess). Inside
 *    withCallerAccess the SQL's coverageSql reads that record's own folderCoverage and never the live
 *    access_pending_coverage table, so on PGLite and Postgres a prefix that became pending after the capture hides nothing
 *    for the record captured before it, and hides every page under it for a record captured after it. The Rust store
 *    must judge folder state by the same record (the policy's `callerRecord` flag, rust/crates/gbrain-store/src/facts/
 *    privacy.rs page_folder_rules_allowed). Each case reads as a member (dana, whose member page names her) and as a
 *    caller bound to no member (an HTTP request with no token), once under a record captured before the narrowing
 *    and once under one captured after it, and asserts the exact facts read, as literals.
 *  - Regression: two store-member helpers dropped `callerRecord` when the record held no folder rules (fact-visibility.ts
 *    storeVisibility's member page policy, private-provenance.ts storePrivacyPolicy), so the store used the live pending
 *    prefixes and hid a page the record still reads (a loss, failing closed). Every caller of those two helpers is a case
 *    here (or, for factReadableUnder, the case in labelled-only-floors.test.ts), so a leak (a fact read that the record
 *    hides) or a loss (a fact missing that it reads) fails on any arm. A member that refuses is recorded as a value
 *    ({ refused }), never skipped, so a refusal where PGLite answers fails the comparison.
 *  - Why existing coverage misses it: the only case that moved a prefix between two captures was factReadableUnder
 *    (labelled-only-floors.test.ts); the other callers were called only under one record, with every prefix already in it.
 *  - Seam: members through createMember; the pending prefix through restrictFolder; the record is the one remoteCallerAccess builds.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createMember, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { drainProjections } from '../../src/core/page-state/projections.ts';

const { parityTest } = parityArms(testBackends());

const CAROL = 'carol-example';
const DANA = 'dana-example';
const DANA_PAGE = `memory/members/${DANA}`;
const CAROL_PAGE = `memory/members/${CAROL}`;
const ENTITY = 'people/open-example';
/** An entity page under the prefix that becomes pending. */
const ENTITY_UNDER = 'memory/members/entity-note';
const WORD = 'zzcaptured';
const SESSION = 'sess-captured';

async function members(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.com' });
  await createMember(engine, backend, { id: CAROL });
  await createMember(engine, backend, { id: DANA });
  await setOwner(engine, 'alice-example');
  await setMemberLabelledOnly(engine, CAROL, true, { remote: false });
}

const note = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
  engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `page ${slug}`, timeline: '', frontmatter }, { sourceId: 'default' });

/**
 * One fact per provenance-page shape, by label: dana's own private fact, the world fact on her page, carol's private fact, a world
 * fact on an open page under the prefix that becomes pending, a world fact on an open page outside it, and a world fact about an
 * entity page that sits under it.
 */
interface FactSeed { id: string; provenance: string; entity: string; visibility: 'world' | 'private' }
const FACTS: readonly FactSeed[] = [
  { id: 'own', provenance: DANA_PAGE, entity: ENTITY, visibility: 'private' },
  { id: 'worldOwn', provenance: DANA_PAGE, entity: ENTITY, visibility: 'world' },
  { id: 'otherMember', provenance: CAROL_PAGE, entity: ENTITY, visibility: 'private' },
  { id: 'openUnder', provenance: 'memory/members/open-note', entity: ENTITY, visibility: 'world' },
  { id: 'openOut', provenance: 'open/plain', entity: ENTITY, visibility: 'world' },
  { id: 'entityUnder', provenance: 'open/plain', entity: ENTITY_UNDER, visibility: 'world' },
];
const LABELS = FACTS.map(f => f.id);
const textOf = (f: FactSeed): string => `${WORD} marker ${f.id}`;

interface Seeded { ids: Map<string, number>; anchor: number; old: number; holds: Map<number, string> }

/** A 1536-wide vector with `head` in the first slots (the similar-fact list ranks by it). */
function vec(...head: number[]): Float32Array {
  const v = new Float32Array(1536);
  head.forEach((x, i) => { v[i] = x; });
  return v;
}

/** The members, the pages and the facts: no folder rule and no pending prefix yet. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<Seeded> {
  await members(engine, backend);
  await note(engine, ENTITY, {}, 'person');
  await note(engine, ENTITY_UNDER, {}, 'person');
  await note(engine, DANA_PAGE, { readable_by: [`member:${DANA}`] });
  await note(engine, CAROL_PAGE, { readable_by: [`member:${CAROL}`] });
  await note(engine, 'memory/members/open-note');
  await note(engine, 'open/plain');
  await drainProjections(engine);
  const ids = new Map<string, number>();
  for (const [i, f] of FACTS.entries()) {
    const row = {
      fact: textOf(f), kind: 'fact', visibility: f.visibility, source: 'test', entity_slug: f.entity, source_markdown_slug: f.provenance,
      row_num: i + 1, source_session: SESSION, claim_metric: 'mrr', claim_value: i + 1, valid_from: new Date(Date.UTC(2026, 4, 1 + i)), embedding: vec(1, 0.01 * (i + 1)), embedding_model: 'm1',
    };
    ids.set(f.id, (await engine.insertFacts([row] as never, { source_id: 'default' })).ids[0]!);
  }
  // The anchor of the similar-fact list sits on no page. The old side of each contested pair is held on an open page outside the prefix.
  const loose = async (fact: string, row_num: number, over: Record<string, unknown> = {}): Promise<number> =>
    (await engine.insertFacts([{ fact, kind: 'fact', visibility: 'world', source: 'test', entity_slug: ENTITY, source_markdown_slug: 'notes/loose', row_num, embedding: vec(1, 0), embedding_model: 'm1', ...over }] as never, { source_id: 'default' })).ids[0]!;
  const anchor = await loose(`${WORD} anchor`, 101);
  const old = await loose(`${WORD} old`, 102, { source_markdown_slug: 'open/plain' });
  return { ids, anchor, old, holds: new Map() };
}

const record = async (engine: BrainEngine, member: string): Promise<Record<string, unknown>> =>
  ({ ...await remoteCallerAccess(engine, undefined, [], 'stdio', null, member, true) });
/** A caller bound to no member: an HTTP request with no token, on a brain whose sources name readers. */
const unbound = async (engine: BrainEngine): Promise<Record<string, unknown>> =>
  ({ ...await remoteCallerAccess(engine, undefined, [], 'http', null, undefined, true) });

/** A typed refusal of the engine as a value, so an arm that refuses where PGLite answers differs from it. */
async function answer<T>(read: () => Promise<T>): Promise<T | { refused: string }> {
  try { return await read(); }
  catch (e) {
    const code = (e as { code?: string } | null)?.code;
    if (code === 'engine_capability_missing') return { refused: code };
    throw e;
  }
}
/** Each named read, answered or refused. */
async function variants(reads: Record<string, () => Promise<unknown>>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, read] of Object.entries(reads)) out[name] = await answer(read);
  return out;
}

/** The labels of the seeded facts a read returned (by id, or by marker text). */
function labelsOf(s: Seeded, rows: ReadonlyArray<{ id?: number | string; fact?: string; text?: string; new_fact_id?: number | string }>): string[] {
  const byId = new Map([...s.ids].map(([label, id]) => [id, label]));
  const out = new Set<string>();
  for (const r of rows) {
    const id = r.id ?? r.new_fact_id;
    const label = id !== undefined && byId.has(Number(id)) ? byId.get(Number(id)) : FACTS.find(f => String(r.fact ?? r.text ?? '').includes(textOf(f)))?.id;
    if (label) out.add(label);
  }
  return LABELS.filter(l => out.has(l));
}

type Read = (engine: BrainEngine, s: Seeded) => Promise<Record<string, unknown>>;
interface Case {
  /** Rows a family needs beyond the facts. */
  prepare?: (engine: BrainEngine, s: Seeded) => Promise<void>;
  read: Read;
}

/**
 * Seeds, captures a record for dana and one for a caller bound to no member, makes `memory/members/` pending, captures them
 * again, and reads under each of the four records. The prefix is pending in the brain for all four reads.
 */
async function underRecords(engine: BrainEngine, backend: ParityBackend, c: Case): Promise<Record<string, Record<string, unknown>>> {
  const s = await seed(engine, backend);
  await c.prepare?.(engine, s);
  const before = await record(engine, DANA);
  const nobodyBefore = await unbound(engine);
  for (const r of [before, nobodyBefore]) {
    expect({ satisfied: [...((r.satisfiedRuleIds as string[] | undefined) ?? [])], coverage: [...((r.folderCoverage as unknown[] | undefined) ?? [])] }).toEqual({ satisfied: [], coverage: [] });
  }
  expect((nobodyBefore.identity as string[] | undefined ?? []).some(p => p.startsWith('member:'))).toBe(false);
  await restrictFolder(engine, backend, 'default', 'memory/members/', 'pending');
  const after = await record(engine, DANA);
  const nobodyAfter = await unbound(engine);
  expect((after.folderCoverage as unknown[]).length).toBeGreaterThan(0);
  expect((nobodyAfter.folderCoverage as unknown[]).length).toBeGreaterThan(0);
  const as = (rec: Record<string, unknown>) => withCallerAccess(rec as never, () => c.read(engine, s));
  const out = { capturedBefore: await as(before), capturedAfter: await as(after), unboundBefore: await as(nobodyBefore), unboundAfter: await as(nobodyAfter) };
  return out;
}

const OPTS = { timeout: 360_000 } as const;
const ALL = (s: Seeded): number[] => [...s.ids.values()];
const CORRECTION_CUE = String.raw`\m(correction|retract(s|ed|ing|ion)?|disregard|scratch that|i misspoke|i was wrong|not what (i|we) (posted|said|wrote)|ignore (the|my|that|what))\M`;

/** A family's case body: the answers under the four records. `expected` is asserted literally, then returned for the cross-arm comparison. */
function caseOf(c: Case, expected: Record<string, Record<string, unknown>>) {
  return async (engine: BrainEngine, backend: ParityBackend) => {
    const out = await underRecords(engine, backend, c);
    expect(out).toEqual(expected);
    return out;
  };
}

const ENTITIES = [ENTITY, ENTITY_UNDER];
const SCOPE = (worldOnly: boolean) => ({ sourceIds: ['default'], worldOnly, excludePrivate: true });
const LISTS = { widened: { excludePrivate: true, visibility: ['world'], limit: 100 }, bare: { excludePrivate: true, visibility: ['world', 'private'], limit: 100 } } as const;
const asRows = (rows: unknown): never => rows as never;

/** The ontology rows of the facts: a value from each provenance page, and an older rival from an open page on the same dimension. */
async function seedOntology(engine: BrainEngine): Promise<void> {
  const from = (slug: string, validFrom: string, entity: string, dimension: string, value: string) =>
    engine.mergeOntologyFact({ entitySlug: entity, dimension, value, source: slug, validFrom, visibility: 'world', status: 'active' });
  for (const f of FACTS) {
    await from(f.provenance, '2026-05-01', f.entity, `role-${f.id}`, `from-${f.id}`);
    await from('open/plain', '2026-01-01', f.entity, `role-${f.id}`, `rival-${f.id}`);
  }
}

describe('engine parity: fact reads under a caller record captured before and after a folder prefix became pending (row 32e-b-5)', () => {
  // Caller 1 (facts-purge.ts listSimilarActiveFacts).
  parityTest('listSimilarActiveFacts reads the facts the captured record reads, not the live pending prefix', {
    methods: ['putPage', 'insertFacts', 'listSimilarActiveFacts'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => variants({
      similar: async () => labelsOf(s, (await engine.listSimilarActiveFacts({ sourceId: 'default', factId: s.anchor, remote: true, excludePrivate: true, minCosine: 0, limit: 100 })).rows as never),
    }),
  }, {
    capturedBefore: {'similar': ['worldOwn', 'openUnder', 'openOut']},
    capturedAfter: {'similar': ['openOut']},
    unboundBefore: {'similar': ['openUnder', 'openOut']},
    unboundAfter: {'similar': ['openOut']},
  }));

  // Caller 2 (facts-rest.ts listContestedProposalPairs).
  parityTest('listContestedProposalPairs reads the pairs of the facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'insertDecideProposal', 'listContestedProposalPairs'], ...OPTS,
  }, caseOf({
    prepare: async (engine, s) => {
      for (const [i, f] of FACTS.entries()) {
        expect(await engine.insertDecideProposal({
          source_id: 'default', sweep_id: 'sweep-1', pair_index: i, new_fact_id: s.ids.get(f.id)!, old_fact_id: s.old,
          direction: 'new_supersedes_old' as const, p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'model-a',
        })).not.toBeNull();
      }
    },
    read: async (engine, s) => variants({
      pairs: async () => labelsOf(s, (await engine.listContestedProposalPairs(ALL(s), { remote: true, excludePrivate: true })).map(r => ({ id: r.new_fact_id }))),
    }),
  }, {
    capturedBefore: {'pairs': ['openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'pairs': ['openOut']},
    unboundBefore: {'pairs': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'pairs': ['openOut']},
  }));

  // Caller 3 (fact-pool.ts poolArgs, also storeVisibility for a world-only scope): listFactsForRelevance and countUncomparableFacts.
  parityTest('the relevance pool (listFactsForRelevance, countUncomparableFacts) reads the facts the captured record reads, world-only or not', {
    methods: ['putPage', 'insertFacts', 'listFactsForRelevance', 'countUncomparableFacts'], ...OPTS,
  }, caseOf({
    prepare: async (engine) => {
      // A twin of each fact embedded by another model: the count of facts that cannot be compared is read through the same pool.
      for (const [i, f] of FACTS.entries()) {
        await engine.insertFacts([{ fact: `${WORD} marker u-${f.id}`, kind: 'fact', visibility: f.visibility, source: 'test', entity_slug: f.entity, source_markdown_slug: f.provenance, row_num: 201 + i, embedding: vec(1, 0.5), embedding_model: 'm2' }] as never, { source_id: 'default' });
      }
    },
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const worldOnly of [true, false]) {
        const scope = SCOPE(worldOnly);
        const tag = worldOnly ? 'world' : 'all';
        Object.assign(out, await variants({
          [`keyword-${tag}`]: async () => labelsOf(s, await engine.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: WORD, limit: 100 })),
          [`entity-${tag}`]: async () => labelsOf(s, await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity: { sourceId: 'default', slug: ENTITY }, limit: 100 })),
          [`uncomparable-${tag}`]: () => engine.countUncomparableFacts({ scope, dims: 1536, model: 'm1', declared: true }),
        }));
      }
      return out;
    },
  }, {
    capturedBefore: {'keyword-world': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'entity-world': ['own', 'worldOwn', 'openUnder', 'openOut'], 'uncomparable-world': [{'source_id': 'default', 'n': 5}], 'keyword-all': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'entity-all': ['own', 'worldOwn', 'openUnder', 'openOut'], 'uncomparable-all': [{'source_id': 'default', 'n': 5}]},
    capturedAfter: {'keyword-world': ['openOut'], 'entity-world': ['openOut'], 'uncomparable-world': [{'source_id': 'default', 'n': 1}], 'keyword-all': ['openOut'], 'entity-all': ['openOut'], 'uncomparable-all': [{'source_id': 'default', 'n': 1}]},
    unboundBefore: {'keyword-world': ['openUnder', 'openOut', 'entityUnder'], 'entity-world': ['openUnder', 'openOut'], 'uncomparable-world': [{'source_id': 'default', 'n': 3}], 'keyword-all': ['openUnder', 'openOut', 'entityUnder'], 'entity-all': ['openUnder', 'openOut'], 'uncomparable-all': [{'source_id': 'default', 'n': 3}]},
    unboundAfter: {'keyword-world': ['openOut'], 'entity-world': ['openOut'], 'uncomparable-world': [{'source_id': 'default', 'n': 1}], 'keyword-all': ['openOut'], 'entity-all': ['openOut'], 'uncomparable-all': [{'source_id': 'default', 'n': 1}]},
  }));

  // Caller 3, the recall pool (facts-recall.ts listPooledFactRows).
  parityTest('listPooledFactRows reads the named facts the captured record reads, world-only or not', {
    methods: ['putPage', 'insertFacts', 'listPooledFactRows'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const worldOnly of [true, false]) {
        Object.assign(out, await variants({
          [worldOnly ? 'world' : 'all']: async () => labelsOf(s, await engine.listPooledFactRows(SCOPE(worldOnly) as never, undefined, ALL(s)) as never),
        }));
      }
      return out;
    },
  }, {
    capturedBefore: {'world': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'all': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'world': ['openOut'], 'all': ['openOut']},
    unboundBefore: {'world': ['openUnder', 'openOut', 'entityUnder'], 'all': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'world': ['openOut'], 'all': ['openOut']},
  }));

  // Caller 4 (facts-trust.ts matchSavedFacts).
  parityTest('matchSavedFacts (the saved-facts arm of search) reads the facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'matchSavedFacts'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => variants({
      saved: async () => labelsOf(s, await engine.matchSavedFacts({ sources: ['default'], terms: [WORD, 'marker'], pats: [null, null], cue: CORRECTION_CUE, supersede: false, excludePrivate: true, worldOnly: true } as never) as never),
    }),
  }, {
    capturedBefore: {'saved': ['openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'saved': ['openOut']},
    unboundBefore: {'saved': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'saved': ['openOut']},
  }));

  // Caller 5 (facts-trust.ts readEntityNewestFacts).
  parityTest('readEntityNewestFacts reads the entities\' newest facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'readEntityNewestFacts'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => variants({
      newest: async () => labelsOf(s, await engine.readEntityNewestFacts({ sourceId: 'default', slugs: ENTITIES, remote: true, worldOnly: true } as never) as never),
    }),
  }, {
    capturedBefore: {'newest': ['openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'newest': ['openOut']},
    unboundBefore: {'newest': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'newest': ['openOut']},
  }));

  // Caller 6 (facts-cycle.ts countWorldFacts).
  parityTest('countWorldFacts counts the facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'countWorldFacts'], ...OPTS,
  }, caseOf({
    read: async (engine) => variants({
      count: () => engine.countWorldFacts({ sourceId: 'default', entitySlugs: ENTITIES, worldOnly: true, excludePrivate: true }),
    }),
  }, {
    capturedBefore: {'count': 5},
    capturedAfter: {'count': 3},
    unboundBefore: {'count': 5},
    unboundAfter: {'count': 3},
  }));

  // Caller 7 (memory-mutation-reads.ts factReadableUnder; also storeVisibility): the widened world-only check, and the plain one.
  parityTest('factReadableUnder admits the facts the captured record reads, under the widened world-only list and the bare one', {
    methods: ['putPage', 'insertFacts', 'factReadableUnder'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const anyVisibility of [false, true]) {
        out[anyVisibility ? 'anyVisibility' : 'worldOnly'] = await answer(async () => {
          const read: string[] = [];
          for (const [label, id] of s.ids) if (await engine.factReadableUnder({ id, sourceId: 'default', anyVisibility, eligibility: undefined, excludePrivate: true })) read.push(label);
          return LABELS.filter(l => read.includes(l));
        });
      }
      return out;
    },
  }, {
    capturedBefore: {'worldOnly': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'anyVisibility': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'worldOnly': ['openOut'], 'anyVisibility': ['openOut']},
    unboundBefore: {'worldOnly': ['openUnder', 'openOut', 'entityUnder'], 'anyVisibility': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'worldOnly': ['openOut'], 'anyVisibility': ['openOut']},
  }));

  // Caller 8 (ontology.ts readFilters): getOntology and findOntologyConflicts.
  parityTest('getOntology and findOntologyConflicts read the ontology rows of the pages the captured record reads', {
    methods: ['putPage', 'insertFacts', 'mergeOntologyFact', 'getOntology', 'findOntologyConflicts'], ...OPTS,
  }, caseOf({
    prepare: async (engine) => seedOntology(engine),
    read: async (engine) => variants({
      ontology: async () => {
        const values: string[] = [];
        for (const entity of ENTITIES) values.push(...(await engine.getOntology(entity, { excludePrivate: true, includeQuarantined: true })).map(r => `${r.dimension}=${r.value}`));
        return values.sort();
      },
      conflicts: async () => (await engine.findOntologyConflicts({ excludePrivate: true })).map(c => `${c.entity_slug}:${c.dimension}:${c.values.length}`).sort(),
    }),
  }, {
    capturedBefore: {'ontology': ['role_entityunder=from-entityUnder', 'role_openout=from-openOut', 'role_openunder=from-openUnder', 'role_othermember=rival-otherMember', 'role_own=rival-own', 'role_worldown=rival-worldOwn'], 'conflicts': ['people/open-example:role_openunder:2']},
    capturedAfter: {'ontology': ['role_openout=from-openOut', 'role_openunder=rival-openUnder', 'role_othermember=rival-otherMember', 'role_own=rival-own', 'role_worldown=rival-worldOwn'], 'conflicts': []},
    unboundBefore: {'ontology': ['role_entityunder=from-entityUnder', 'role_openout=from-openOut', 'role_openunder=from-openUnder', 'role_othermember=rival-otherMember', 'role_own=rival-own', 'role_worldown=rival-worldOwn'], 'conflicts': ['people/open-example:role_openunder:2']},
    unboundAfter: {'ontology': ['role_openout=from-openOut', 'role_openunder=rival-openUnder', 'role_othermember=rival-otherMember', 'role_own=rival-own', 'role_worldown=rival-worldOwn'], 'conflicts': []},
  }));

  // Caller 9 (write-attribution.ts readRowAttribution, a fact).
  parityTest('readRowAttribution (a fact) reads the facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'readRowAttribution'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => variants({
      attribution: async () => {
        const read: string[] = [];
        for (const f of FACTS) if (await engine.readRowAttribution({ kind: 'fact', id: s.ids.get(f.id)!, sourceId: 'default', slug: f.entity, worldOnly: true, excludePrivate: true })) read.push(f.id);
        return LABELS.filter(l => read.includes(l));
      },
    }),
  }, {
    capturedBefore: {'attribution': ['openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'attribution': ['openOut']},
    unboundBefore: {'attribution': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'attribution': ['openOut']},
  }));

  // Caller 10 (brief-reads.ts readBriefWorldFacts).
  parityTest('readBriefWorldFacts reads the world facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'readBriefWorldFacts'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => variants({
      brief: async () => labelsOf(s, await engine.readBriefWorldFacts(ALL(s)) as never),
    }),
  }, {
    capturedBefore: {'brief': ['openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'brief': ['openOut']},
    unboundBefore: {'brief': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'brief': ['openOut']},
  }));

  // Caller 11 (facts.ts factPolicy; the visibility list is storeVisibility): the fact lists, widened and bare.
  parityTest('listFactsSince, listFactsByEntity, listFactsKeyset and listFactsBySession read the facts the captured record reads, widened or bare', {
    methods: ['putPage', 'insertFacts', 'listFactsSince', 'listFactsByEntity', 'listFactsKeyset', 'listFactsBySession'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const [tag, shape] of Object.entries(LISTS)) {
        Object.assign(out, await variants({
          [`since-${tag}`]: async () => labelsOf(s, asRows(await engine.listFactsSince('default', new Date(0), shape as never))),
          [`byEntity-${tag}`]: async () => labelsOf(s, asRows(await engine.listFactsByEntity('default', ENTITY, shape as never))),
          [`byEntityUnder-${tag}`]: async () => labelsOf(s, asRows(await engine.listFactsByEntity('default', ENTITY_UNDER, shape as never))),
          [`keyset-${tag}`]: async () => labelsOf(s, asRows(await engine.listFactsKeyset('default', null, shape as never))),
          [`bySession-${tag}`]: async () => labelsOf(s, asRows(await engine.listFactsBySession('default', SESSION, shape as never))),
        }));
      }
      return out;
    },
  }, {
    capturedBefore: {'since-widened': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'byEntity-widened': ['own', 'worldOwn', 'openUnder', 'openOut'], 'byEntityUnder-widened': ['entityUnder'], 'keyset-widened': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'bySession-widened': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'since-bare': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'byEntity-bare': ['own', 'worldOwn', 'openUnder', 'openOut'], 'byEntityUnder-bare': ['entityUnder'], 'keyset-bare': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'bySession-bare': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'since-widened': ['openOut'], 'byEntity-widened': ['openOut'], 'byEntityUnder-widened': [], 'keyset-widened': ['openOut'], 'bySession-widened': ['openOut'], 'since-bare': ['openOut'], 'byEntity-bare': ['openOut'], 'byEntityUnder-bare': [], 'keyset-bare': ['openOut'], 'bySession-bare': ['openOut']},
    unboundBefore: {'since-widened': ['openUnder', 'openOut', 'entityUnder'], 'byEntity-widened': ['openUnder', 'openOut'], 'byEntityUnder-widened': ['entityUnder'], 'keyset-widened': ['openUnder', 'openOut', 'entityUnder'], 'bySession-widened': ['openUnder', 'openOut', 'entityUnder'], 'since-bare': ['openUnder', 'openOut', 'entityUnder'], 'byEntity-bare': ['openUnder', 'openOut'], 'byEntityUnder-bare': ['entityUnder'], 'keyset-bare': ['openUnder', 'openOut', 'entityUnder'], 'bySession-bare': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'since-widened': ['openOut'], 'byEntity-widened': ['openOut'], 'byEntityUnder-widened': [], 'keyset-widened': ['openOut'], 'bySession-widened': ['openOut'], 'since-bare': ['openOut'], 'byEntity-bare': ['openOut'], 'byEntityUnder-bare': [], 'keyset-bare': ['openOut'], 'bySession-bare': ['openOut']},
  }));

  // Caller 11, listSupersessions (also storeVisibility).
  parityTest('listSupersessions reads the superseded facts the captured record reads, widened or bare', {
    methods: ['putPage', 'insertFacts', 'expireFact', 'listSupersessions'], ...OPTS,
  }, caseOf({
    prepare: async (engine, s) => {
      for (const id of ALL(s)) expect(await engine.expireFact(id, { supersededBy: s.anchor, at: new Date(Date.UTC(2026, 5, 1)) })).toBe(true);
    },
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const [tag, shape] of Object.entries(LISTS)) {
        out[`supersessions-${tag}`] = await answer(async () => labelsOf(s, asRows(await engine.listSupersessions('default', { visibility: shape.visibility as never, excludePrivate: true } as never))));
      }
      return out;
    },
  }, {
    capturedBefore: {'supersessions-widened': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'supersessions-bare': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'supersessions-widened': ['openOut'], 'supersessions-bare': ['openOut']},
    unboundBefore: {'supersessions-widened': ['openUnder', 'openOut', 'entityUnder'], 'supersessions-bare': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'supersessions-widened': ['openOut'], 'supersessions-bare': ['openOut']},
  }));

  // Caller 11, findTrajectory (also storeVisibility).
  parityTest('findTrajectory reads the points of the facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'findTrajectory'], ...OPTS,
  }, caseOf({
    read: async (engine, s) => {
      const out: Record<string, unknown> = {};
      for (const entity of ENTITIES) {
        out[entity] = await answer(async () => labelsOf(s, asRows(await engine.findTrajectory({ entitySlug: entity, sourceIds: ['default'], remote: true, excludePrivate: true } as never))));
      }
      return out;
    },
  }, {
    capturedBefore: {'people/open-example': ['own', 'worldOwn', 'openUnder', 'openOut'], 'memory/members/entity-note': ['entityUnder']},
    capturedAfter: {'people/open-example': ['openOut'], 'memory/members/entity-note': []},
    unboundBefore: {'people/open-example': ['openUnder', 'openOut'], 'memory/members/entity-note': ['entityUnder']},
    unboundAfter: {'people/open-example': ['openOut'], 'memory/members/entity-note': []},
  }));

  // Caller 11, listUnattributedFacts: facts with no entity, one per provenance page.
  parityTest('listUnattributedFacts reads the entity-less facts the captured record reads', {
    methods: ['putPage', 'insertFacts', 'listUnattributedFacts'], ...OPTS,
  }, caseOf({
    prepare: async (engine) => {
      for (const [i, f] of FACTS.entries()) {
        await engine.insertFacts([{ fact: `${textOf(f)} loose`, kind: 'fact', visibility: f.visibility, source: 'test', entity_slug: null, source_markdown_slug: f.provenance, row_num: 301 + i, embedding: null }] as never, { source_id: 'default' });
      }
    },
    read: async (engine, s) => variants({
      worldOnly: async () => labelsOf(s, asRows(await engine.listUnattributedFacts({ sourceIds: ['default'], worldOnly: true, excludePrivateProvenance: true, limit: 100, offset: 0 }))),
      allVisibility: async () => labelsOf(s, asRows(await engine.listUnattributedFacts({ sourceIds: ['default'], worldOnly: false, excludePrivateProvenance: true, limit: 100, offset: 0 }))),
    }),
  }, {
    capturedBefore: {'worldOnly': ['worldOwn', 'openUnder', 'openOut', 'entityUnder'], 'allVisibility': ['own', 'worldOwn', 'openUnder', 'openOut', 'entityUnder']},
    capturedAfter: {'worldOnly': ['openOut', 'entityUnder'], 'allVisibility': ['openOut', 'entityUnder']},
    unboundBefore: {'worldOnly': ['openUnder', 'openOut', 'entityUnder'], 'allVisibility': ['openUnder', 'openOut', 'entityUnder']},
    unboundAfter: {'worldOnly': ['openOut', 'entityUnder'], 'allVisibility': ['openOut', 'entityUnder']},
  }));

  // storeVisibility user: trust-proposals.ts listUnreadablePrivacyHoldIds.
  parityTest('listUnreadablePrivacyHoldIds hides the privacy holds of the facts the captured record does not read', {
    methods: ['putPage', 'insertFacts', 'insertTrustProposal', 'listUnreadablePrivacyHoldIds'], ...OPTS,
  }, caseOf({
    prepare: async (engine, s) => {
      for (const f of FACTS) {
        const { id } = await engine.insertTrustProposal({ action: 'supersede_fact', sourceId: 'default', target: { table: 'facts', id: s.ids.get(f.id)! }, before: { visibility: 'private' }, after: { fact: 'restated' }, proposer: 'parity' });
        s.holds.set(id, f.id);
      }
    },
    read: async (engine, s) => variants({
      kept: async () => {
        const hidden = new Set(await engine.listUnreadablePrivacyHoldIds([...s.holds.keys()]));
        return LABELS.filter(l => ![...s.holds].some(([id, label]) => label === l && hidden.has(id)));
      },
    }),
  }, {
    capturedBefore: {'kept': ['own']},
    capturedAfter: {'kept': []},
    unboundBefore: {'kept': []},
    unboundAfter: {'kept': []},
  }));
});
