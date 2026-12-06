/**
 * BrainEngine parity: the ontology reads a remote caller's operations reach, over the served wire: an entity's resolved
 * dimensions (getOntology, the ontology_get tool and the entity context), the dimensions the brain tracks
 * (discoverOntologyDimensions, ontology_dimensions) and the dimensions whose current values disagree
 * (findOntologyConflicts, ontology_conflicts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example (and, for the ontology reads, alice-example with a private-readable grant on the default source), answers what PGLite answers in process for the
 *    same caller: over observations whose provenance page is open, owner-private, readable only by alice-example (no caller reads a fact
 *    from such a page), a diary page or a page in another source, about entities whose own page is open, readers-only
 *    or owner-private, with a private-visibility fact, a quarantined novel dimension, a closed stint
 *    and a forward supersession, with and without the privacy flag, with the options the ontology operations pass
 *    (readPolicyOpts, world-only facts, no diary), with a source scope, and for an entity or a window with no rows.
 *  - Regression: a served answer that differs from the in-process one (a hidden provenance page's observation shown or an
 *    open one's dropped, a conflict that survives its hidden value, a dimension count that moved, an as-of day resolved
 *    to the wrong value) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: timeline.test.ts, ontology-propose.test.ts and fact-callers cases call these members
 *    on the arm's own engine, with no remote caller or one reader identity at a time, and no served case calls them with a
 *    remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and observations are written with typed members (putPage, mergeOntologyFact); the reads run inside
 *    withRemoteCaller as ontology_get, ontology_dimensions and ontology_conflicts call them. getOntology reads "now" when
 *    no `asof` is given, so every stint starts on a fixed past day and ends on a fixed day or stays open, and the answer
 *    for "now" holds only values that no later day changes. Fact ids are per arm and are left out; each observation is
 *    named by its dimension, value and provenance.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { OntologyConflict, OntologyValue } from '../../src/core/types.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, pick, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
/** A member whose grant also lets it read the private-readable facts of the default source (private_facts: granted_sources). */
const asGranted = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true }, fn));
type As = typeof asWorld;

/** What the ontology operations pass for a remote caller: world-only facts, no diary provenance, the privacy flag and the read policy. */
const PROD = { visibility: ['world' as const], excludeDiary: true, excludePrivate: true, requireSafeChunks: true, takesHoldersAllowList: ['world'] };

const OPEN = 'companies/acme';
const OPEN_2 = 'meetings/2026-01-01-acme';
const PRIV = 'notes/zqprivmark-provenance';
const READERS = 'notes/zqreadersmark-provenance';
const DIARY = 'life/diary/2026-06-18';

const values = (rows: OntologyValue[]) =>
  sorted(rows.map(r => pick(r, ['dimension', 'value', 'confidence', 'source', 'valid_from', 'valid_to', 'status'])), r => `${r.dimension}|${r.value}|${r.source}`);
const conflictView = (rows: OntologyConflict[]) =>
  sorted(rows.map(c => ({ entity_slug: c.entity_slug, dimension: c.dimension, values: sorted(c.values.map(v => `${v.value}|${v.source}|${v.confidence}`)) })), c => `${c.entity_slug}|${c.dimension}`);

const READERS_ENTITY = 'people/jane-zqreadersmark';
const PRIV_ENTITY = 'people/jane-zqprivmark';
const ENTITIES = ['people/sarah-chen', 'people/bob-jones', 'people/carl-example', 'people/dora-example', 'people/erin-example', READERS_ENTITY, PRIV_ENTITY, 'people/nobody'];

/** The entity brain plus observations about six entities; see the comments for which are open, hidden or in the second source. */
async function seedOntology(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const note = (slug: string, frontmatter: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter });
  await note(DIARY);
  await note(PRIV, { visibility: 'private' });
  await note(READERS, { readable_by: ['alice-example'] });
  const obs = (entitySlug: string, dimension: string, value: string, source: string, validFrom: string, extra: Record<string, unknown> = {}) =>
    engine.mergeOntologyFact({ entitySlug, dimension, value, source, validFrom, visibility: 'world', ...extra });
  // sarah: a forward supersession, a closed stint, observations from each kind of provenance, a private fact, a novel (quarantined) dimension and a second-source stint.
  await obs('people/sarah-chen', 'role', 'founder', OPEN, '2024-01-01', { confidence: 0.8 });
  await obs('people/sarah-chen', 'role', 'advisor', OPEN_2, '2026-05-01');
  await obs('people/sarah-chen', 'relation', 'friend', OPEN, '2023-01-01', { validTo: '2024-06-01' });
  await obs('people/sarah-chen', 'employer', 'Acme', OPEN, '2024-01-01', { confidence: 0.95 });
  await obs('people/sarah-chen', 'location', 'SF', OPEN, '2024-01-01', { visibility: 'private' });
  await obs('people/sarah-chen', 'expertise', 'chess', PRIV, '2024-01-01');
  await obs('people/sarah-chen', 'affect', 'warm', READERS, '2024-01-01');
  await obs('people/sarah-chen', 'reliability', 'high', DIARY, '2024-01-01');
  await obs('people/sarah-chen', 'vibe', 'chaotic', OPEN, '2024-01-01');
  await obs('people/sarah-chen', 'role', 'partner', 'meetings/z', '2025-01-01', { sourceId: 'second' });
  // bob: a backdated disagreement between two open provenances.
  await obs('people/bob-jones', 'role', 'advisor', OPEN, '2026-05-01', { confidence: 0.9 });
  await obs('people/bob-jones', 'role', 'founder', OPEN_2, '2026-01-01', { confidence: 0.6 });
  // carl, dora, erin: a disagreement that needs a private provenance page, a diary page or a private fact to exist.
  await obs('people/carl-example', 'role', 'open', OPEN, '2026-05-01');
  await obs('people/carl-example', 'role', 'hidden', PRIV, '2026-01-01');
  await obs('people/carl-example', 'employer', 'open', OPEN, '2026-05-01');
  await obs('people/carl-example', 'employer', 'readers', READERS, '2026-01-01');
  await obs('people/dora-example', 'role', 'open', OPEN, '2026-05-01');
  await obs('people/dora-example', 'role', 'diary', DIARY, '2026-01-01');
  await obs('people/erin-example', 'role', 'open', OPEN, '2026-05-01');
  await obs('people/erin-example', 'role', 'secret', OPEN_2, '2026-01-01', { visibility: 'private' });
  // Entities whose own page hides them: a readers-only page (alice-example reads it) and an owner-private page (only a private-readable grant reads it).
  await obs(READERS_ENTITY, 'role', 'open', OPEN, '2026-05-01');
  await obs(READERS_ENTITY, 'role', 'older', OPEN_2, '2026-01-01');
  await obs(PRIV_ENTITY, 'role', 'open', OPEN, '2026-05-01');
  await obs(PRIV_ENTITY, 'role', 'older', OPEN_2, '2026-01-01');
  // The same entity in the second source disagrees with itself there.
  await obs('people/bob-jones', 'role', 'advisor', 'meetings/y', '2026-05-01', { sourceId: 'second' });
  await obs('people/bob-jones', 'role', 'intern', 'meetings/x', '2026-01-01', { sourceId: 'second' });
}

parityTest('a remote caller reads the resolved ontology of an entity as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'mergeOntologyFact', 'getOntology'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedOntology(engine, backend);
  const read = async (as: As) => {
    const out: Record<string, unknown> = {};
    for (const entity of ENTITIES) {
      out[entity] = {
        plain: values(await as(() => engine.getOntology(entity))),
        privacy: values(await as(() => engine.getOntology(entity, { excludePrivate: true }))),
        prod: values(await as(() => engine.getOntology(entity, { ...PROD, sourceId: 'default' }))),
        prodPast: values(await as(() => engine.getOntology(entity, { ...PROD, sourceId: 'default', asof: '2024-03-01' }))),
        before: values(await as(() => engine.getOntology(entity, { excludePrivate: true, asof: '2020-01-01' }))),
        confident: values(await as(() => engine.getOntology(entity, { excludePrivate: true, minConfidence: 0.85 }))),
        quarantined: values(await as(() => engine.getOntology(entity, { excludePrivate: true, includeQuarantined: true }))),
        worldOnly: values(await as(() => engine.getOntology(entity, { excludePrivate: true, visibility: ['world'] }))),
        noDiary: values(await as(() => engine.getOntology(entity, { excludePrivate: true, excludeDiary: true }))),
        second: values(await as(() => engine.getOntology(entity, { excludePrivate: true, sourceId: 'second' }))),
        federated: values(await as(() => engine.getOntology(entity, { excludePrivate: true, sourceIds: ['default', 'second'] }))),
        absent: values(await as(() => engine.getOntology(entity, { excludePrivate: true, sourceId: 'absent' }))),
      };
    }
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice), granted: await read(asGranted) };
  type Per = { privacy: Array<{ dimension: string }>; prod: Array<{ dimension: string }>; prodPast: Array<{ dimension: string }>; second: Array<{ dimension: string }> };
  const dims = (side: Record<string, unknown>, entity: string, key: keyof Per) => (side[entity] as Per)[key].map(r => r.dimension);
  // Not vacuous: the open provenance answers, a private provenance page's observation does not reach the world caller, and the second source answers by itself.
  expect(dims(answer.world, 'people/sarah-chen', 'prod')).toContain('employer');
  expect(dims(answer.world, 'people/sarah-chen', 'prod')).not.toContain('expertise');
  expect(dims(answer.world, 'people/sarah-chen', 'prodPast')).toContain('relation');
  expect(dims(answer.world, 'people/sarah-chen', 'second')).toEqual(['role']);
  expect(dims(answer.world, 'people/nobody', 'privacy')).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the ontology conflicts as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'mergeOntologyFact', 'findOntologyConflicts'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedOntology(engine, backend);
  const read = async (as: As) => ({
    plain: conflictView(await as(() => engine.findOntologyConflicts())),
    privacy: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true }))),
    prod: conflictView(await as(() => engine.findOntologyConflicts({ ...PROD, sourceId: 'default' }))),
    confident: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, minConfidence: 0.8 }))),
    worldOnly: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, visibility: ['world'] }))),
    noDiary: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, excludeDiary: true }))),
    second: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, sourceId: 'second' }))),
    federated: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, sourceIds: ['default', 'second'] }))),
    absent: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, sourceId: 'absent' }))),
    // A floor above every observation leaves nothing to disagree.
    unreachable: conflictView(await as(() => engine.findOntologyConflicts({ excludePrivate: true, minConfidence: 0.99 }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice), granted: await read(asGranted) };
  const entities = (rows: Array<{ entity_slug: string }>) => rows.map(r => r.entity_slug);
  // Not vacuous: the open disagreement is found; the ones that need a private page, a private fact or the diary are not found by the world caller.
  expect(entities(answer.world.prod)).toEqual(['people/bob-jones']);
  expect(entities(answer.world.plain).length).toBeGreaterThan(2);
  expect(entities(answer.world.second)).toEqual(['people/bob-jones']);
  // A readers-only entity page answers for alice-example only; an owner-private one for the granted member only.
  expect(entities(answer.world.privacy)).not.toContain(READERS_ENTITY);
  expect(entities(answer.alice.privacy)).toContain(READERS_ENTITY);
  expect(entities(answer.alice.privacy)).not.toContain(PRIV_ENTITY);
  expect(entities(answer.granted.privacy)).toContain(PRIV_ENTITY);
  expect(answer.world.absent).toEqual([]);
  expect(answer.world.unreachable).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the dimensions the brain tracks as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'mergeOntologyFact', 'discoverOntologyDimensions'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedOntology(engine, backend);
  const read = async (as: As) => {
    const view = async (opts?: { sourceId?: string; sourceIds?: string[] }) => sorted(await as(() => engine.discoverOntologyDimensions(opts)), r => r.dimension);
    return {
      all: await view(),
      none: await view({}),
      scoped: await view({ sourceId: 'default' }),
      second: await view({ sourceId: 'second' }),
      federated: await view({ sourceIds: ['default', 'second'] }),
      secondOnly: await view({ sourceIds: ['second'] }),
      absent: await view({ sourceId: 'absent' }),
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const found = (rows: Array<{ dimension: string; entities: number }>, dimension: string) => rows.find(r => r.dimension === dimension)?.entities;
  // Not vacuous: the default source tracks the role dimension across entities, the second source tracks the roles of two entities, and an absent source tracks none.
  expect(found(answer.world.scoped, 'role')).toBeGreaterThan(2);
  expect(found(answer.world.second, 'role')).toBe(2);
  expect(answer.world.absent).toEqual([]);
  return answer;
});
