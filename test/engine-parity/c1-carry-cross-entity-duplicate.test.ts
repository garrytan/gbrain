/**
 * C1 carry 1d (EMBER-c1-100): the cross-entity duplicate lookup of `remember` (facts/cross-entity-duplicate.ts
 * findCrossEntityDuplicates), on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after a save, the lookup names the active facts of the same source on another entity whose claim has the
 *    same fingerprint, newest first, and leaves out the saved row, a fact of the same entity, an expired or superseded
 *    fact, an audit-source row and a fact of another source. The answer (entity and match kind, ids named by text) is
 *    the same on every arm, so `remember` prints the same `cross_entity_duplicate` notice on every arm.
 *  - Regression: the exact-match candidate read went through `executeRaw`, which the Rust engine refuses; the lookup's
 *    catch turned the refusal into an empty answer, so `remember` on a Rust brain silently printed no notice
 *    (probe: cross-entity-duplicate.ts:184 via persistence/memory-mutations.ts:384).
 *  - Why existing coverage misses it: test/remember-cross-entity-duplicate-11411.test.ts runs on the SQL engines only,
 *    and the catch hides a refusal as "no duplicates".
 *  - Seam: none. Facts are seeded through typed members; the strict wrapper turns a typed refusal inside the lookup
 *    into a failure, so the catch cannot hide it. A second case covers the private, member-page, slug-prefix and
 *    trust-floor shapes and the notice text.
 *  - V1a (EMBER-c1-130): stdio MCP `remember` is a remote caller with no member page, and the Rust member refused it, so
 *    a Rust brain printed no notice where PGLite and Postgres did. The privacy cases run that remote lookup on every
 *    arm and pin each hiding rule of buildVisibilityClause's remote arm: (a) a non-world fact, (b) a fact on an owned
 *    memory page, (c) privateFactFilterForReader (a page the caller may not read, a private entity page), (d) with
 *    excludePrivate the provenance floor (a private provenance page, an owner-only source, a folder rule; a labelled-only
 *    caller refuses below), and (e) the same lookup with excludePrivate unset. The notice, present or absent, is part of
 *    each answer. The shapes the store does not model refuse by name on Rust, one case each.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { findCrossEntityDuplicates } from '../../src/core/facts/cross-entity-duplicate.ts';
import { crossEntityDuplicateNotice } from '../../src/core/interop-notices.ts';
import { findCrossEntityExactCandidates as rustMember } from '../../src/core/rust-engine/store-members/c1-carry-reads.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { parseEmbedding } from '../../src/core/utils.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** The engine, with a typed refusal from any member recorded (the lookup's catch would otherwise hide it). */
function strict(engine: BrainEngine, refusals: string[]): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(next, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refusals.push(prop);
          throw error;
        });
      };
    },
  });
}

const SRC = 'default';
const CLAIM = 'Prefers tea over coffee';

describe('C1 carry 1d: the cross-entity duplicate lookup of remember', () => {
  parityTest('names the same-claim facts of other entities and leaves out the rest, with no refusal', {
    methods: ['insertFact', 'expireFact', 'findCrossEntityExactCandidates'],
  }, async (raw) => {
    const refusals: string[] = [];
    const engine = strict(raw, refusals);
    const save = async (fact: string, entity_slug: string | null, source = 'mcp:remember', visibility: 'world' | 'private' = 'world') =>
      (await engine.insertFact({ fact, entity_slug, source, visibility, valid_from: new Date(Date.UTC(2026, 4, 1)) }, { source_id: SRC })).id as number;
    const names = new Map<number, string>();
    const name = (id: number, label: string) => { names.set(id, label); return id; };
    name(await save(CLAIM, 'people/bob-example'), 'bob');
    name(await save(`  ${CLAIM.toUpperCase()}  `, 'people/carol-example'), 'carol-folded');
    name(await save(CLAIM, null), 'no-entity');
    name(await save(CLAIM, 'people/alice-example'), 'alice-same-entity');
    name(await save('Prefers coffee over tea', 'people/dan-example'), 'other-claim');
    const gone = name(await save(CLAIM, 'people/erin-example'), 'expired');
    await engine.expireFact(gone);
    name(await save(CLAIM, 'people/frank-example', 'cli:extract-conversation-facts:terminal:v2'), 'audit');
    name(await save(CLAIM, 'people/gina-example', 'mcp:remember', 'private'), 'private');
    name((await engine.insertFact({ fact: CLAIM, entity_slug: 'people/ivy-example', source: 'mcp:remember', visibility: 'world',
      valid_until: new Date(Date.UTC(2999, 0, 1)) }, { source_id: SRC })).id as number, 'ends-later');
    const saved = name(await save(CLAIM, 'people/alice-example'), 'saved');
    const matches = await findCrossEntityDuplicates(engine, {
      sourceId: SRC, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'world', remote: false,
    });
    // The member's own rows: ids as numbers, the end date as a Date, and the withdrawal reach of each copy.
    const rows = (await engine.findCrossEntityExactCandidates({
      sourceId: SRC, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'world', remote: false,
      excludePrivate: false, memberPageSlug: null,
    })).map(r => ({ ...r, id: names.get(Number(r.id)) ?? 'unknown', idType: typeof r.id,
      valid_until: r.valid_until instanceof Date ? r.valid_until.toISOString() : r.valid_until }));
    const out = { matches: matches.map(m => ({ ...m, id: names.get(m.id) ?? 'unknown' })), rows, refusals };
    expect(out.refusals).toEqual([]);
    expect(out.matches.map(m => m.id)).toEqual(['ends-later', 'no-entity', 'carol-folded', 'bob']);
    expect(out.rows.map(r => [r.id, r.withdrawal_covers_survivor, r.valid_until])).toEqual([
      ['ends-later', false, '2999-01-01T00:00:00.000Z'], ['no-entity', true, null], ['carol-folded', false, null], ['bob', false, null],
    ]);
    return out;
  });

  // Every lookup here finds at least 3 exact matches, so the lookup returns before its semantic stage. That stage
  // reads the saved row's embedding through `executeRaw` (cross-entity-duplicate.ts, the semantic `try`), which a Rust
  // brain still refuses; it is a named limit, outside this member.
  parityTest('private, member-page, slug-prefix and trust-floor lookups place the same rows, and the notice reads the same', {
    methods: ['transaction', 'applyTransactionSettings', 'insertFact', 'insertFacts', 'findCrossEntityExactCandidates'],
  }, async (raw) => {
    const refusals: string[] = [];
    const engine = strict(raw, refusals);
    const names = new Map<number, string>();
    const name = (id: number, label: string) => { names.set(id, label); return id; };
    const save = async (entity_slug: string | null, visibility: 'world' | 'private' = 'world') =>
      (await engine.insertFact({ fact: CLAIM, entity_slug, source: 'mcp:remember', visibility }, { source_id: SRC })).id as number;
    const onPage = async (slug: string, entity_slug: string, row_num: number) =>
      ((await engine.insertFacts([{ fact: CLAIM, entity_slug, source_markdown_slug: slug, row_num, kind: 'fact', visibility: 'world',
        source: 'fence' }] as never, { source_id: SRC })) as { ids: number[] }).ids[0]!;
    const curated = (entity_slug: string) => engine.transaction(async (tx) => {
      await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['operator_curated', JSON.stringify({ channel: 'cli:put' })]);
      return (await tx.insertFact({ fact: CLAIM, entity_slug, source: 'mcp:remember', visibility: 'world' }, { source_id: SRC })).id as number;
    });
    name(await save('people/bob-example'), 'bob');
    name(await save('people/bob2-example'), 'bob2');
    name(await save('people/carol-example', 'private'), 'private');
    for (const n of [1, 2, 3]) name(await onPage('memory/members/alice-example', `people/dan${n}-example`, n), `member-page-${n}`);
    name(await onPage('notes/a', 'people/frank-example', 1), 'note');
    for (const who of ['hana', 'ivan', 'jo']) name(await curated(`people/${who}-example`), `curated-${who}`);
    const saved = await save('people/alice-example');
    const look = async (extra: Record<string, unknown>) => (await findCrossEntityDuplicates(engine, {
      sourceId: SRC, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'world', remote: false, ...extra,
    })).map(m => ({ ...m, id: names.get(m.id) ?? 'unknown' }));
    const world = await findCrossEntityDuplicates(engine, {
      sourceId: SRC, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'world', remote: false,
    });
    const notice = crossEntityDuplicateNotice({ sourceId: SRC, savedId: 'saved', savedEntity: 'people/alice-example',
      matches: world.map(m => ({ ...m, id: 0 })) });
    const out = {
      world: await look({}),
      private: await look({ visibility: 'private' }),
      memberPage: await look({ memberPageSlug: 'memory/members/alice-example' }),
      peoplePrefix: await look({ slugPrefixes: ['People/'] }),
      notesPrefix: await look({ slugPrefixes: ['people/', 'notes/*'] }),
      floor: await look({ eligibility: { floor: 'operator_curated' } }),
      notice: { code: notice.code, why: notice.why },
      refusals,
    };
    const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id);
    expect(out.refusals).toEqual([]);
    expect(ids(out.world)).toEqual(['curated-jo', 'curated-ivan', 'curated-hana', 'note', 'bob2']);
    expect(ids(out.private)).toEqual(['curated-jo', 'curated-ivan', 'curated-hana', 'note', 'private']);
    expect(ids(out.memberPage)).toEqual(['member-page-3', 'member-page-2', 'member-page-1']);
    expect(ids(out.peoplePrefix)).toEqual(['curated-jo', 'curated-ivan', 'curated-hana', 'bob2', 'bob']);
    expect(ids(out.notesPrefix)).toEqual(['curated-jo', 'curated-ivan', 'curated-hana', 'note', 'bob2']);
    expect(ids(out.floor)).toEqual(['curated-jo', 'curated-ivan', 'curated-hana']);
    expect(out.notice.code).toBe('cross_entity_duplicate');
    return out;
  });
});

test('the Rust member drops blank slug prefixes, normalizes the rest, and passes an empty member page as none', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const brain = { listCrossEntityExactCandidates: async (args: Record<string, unknown>) => { sent.push(args); return []; } };
  const call = (slugPrefixes: string[]) => (rustMember as (b: unknown, q: unknown) => Promise<unknown>)(brain, {
    sourceId: SRC, savedId: 1, fact: CLAIM, entitySlug: null, visibility: 'private', remote: false, excludePrivate: false,
    memberPageSlug: '', slugPrefixes, eligibility: { floor: 'agent_written', suppressFlagged: true },
  });
  await call(['', 'Notes/*']);
  await call(['', '']);
  expect(sent).toEqual([
    { sourceId: SRC, savedId: 1, entitySlug: null, fact: CLAIM, visibility: 'private', memberPageSlug: null, slugPrefixes: ['notes/'],
      minTrust: 'agent_written', suppressFlagged: true },
    { sourceId: SRC, savedId: 1, entitySlug: null, fact: CLAIM, visibility: 'private', memberPageSlug: null, slugPrefixes: [],
      minTrust: 'agent_written', suppressFlagged: true },
  ]);
});


const ALICE = ['member:alice-example'];
type Access = Record<string, unknown>;

/**
 * Three facts every served caller reads (so the lookup returns before its semantic stage), then one
 * newer fact per hiding rule of the remote arm: a leak sorts first. Returns the saved id and the label of each fact id.
 */
async function seedPrivacy(engine: BrainEngine): Promise<{ saved: number; names: Map<number, string> }> {
  const names = new Map<number, string>();
  const note = (frontmatter: Record<string, unknown>) => ({ type: 'note' as const, title: 't', compiled_truth: 'body', timeline: '', frontmatter });
  for (const [slug, fm] of [['notes/open', {}], ['notes/secret', { visibility: 'private' }], ['notes/kept-alice', { readable_by: ALICE }],
    ['notes/kept-charlie', { readable_by: ['member:charlie-example'] }], ['people/hidden-example', { visibility: 'private' }], ['ruled/x', {}]] as const) {
    await engine.putPage(slug, note(fm as Record<string, unknown>));
  }
  const save = async (label: string, entity_slug: string, visibility: 'world' | 'private' = 'world') =>
    names.set((await engine.insertFact({ fact: CLAIM, entity_slug, source: 'mcp:remember', visibility }, { source_id: SRC })).id as number, label);
  let row = 0;
  const onPage = async (label: string, slug: string, entity_slug: string) => names.set(((await engine.insertFacts([{ fact: CLAIM, entity_slug,
    source_markdown_slug: slug, row_num: ++row, kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: SRC })) as { ids: number[] }).ids[0]!, label);
  await save('open-1', 'people/bob-example');
  await save('open-2', 'people/bob2-example');
  await onPage('open-3', 'notes/open', 'people/jo-example');
  await save('a:private-fact', 'people/carol-example', 'private');
  await onPage('b:owned-memory-page', 'memory/members/alice-example', 'people/dan-example');
  await onPage('d:private-page', 'notes/secret', 'people/erin-example');
  await onPage('c:readers-alice-page', 'notes/kept-alice', 'people/frank-example');
  await onPage('c:readers-charlie-page', 'notes/kept-charlie', 'people/gina-example');
  await save('c:private-entity', 'people/hidden-example');
  await onPage('d:folder-rule-page', 'ruled/x', 'people/ivy-example');
  await engine.ensureAccessPolicyState(SRC);
  await engine.applyAccessRuleChanges(SRC, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'ruled/', readable_by: ALICE, covers_derived: true }],
    pending: ['ruled/x'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(SRC);
  const saved = (await engine.insertFact({ fact: CLAIM, entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: SRC })).id as number;
  return { saved, names };
}

/** The remote exact read stdio MCP `remember` sends, straight to the member (the lookup's catch would hide a refusal). */
function remoteExact(engine: BrainEngine, saved: number, names: Map<number, string>, extra: Record<string, unknown> = {}, sourceId = SRC) {
  return engine.findCrossEntityExactCandidates({ sourceId, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'private',
    remote: true, excludePrivate: true, memberPageSlug: null, ...extra }).then(rows => rows.map(r => names.get(Number(r.id)) ?? 'unknown'));
}

/** On a SQL arm, the answer; on Rust, the member must refuse by `why`, and the refusal ends the case. */
async function refusedOnRust(backend: string, run: () => Promise<string[]>, why: RegExp): Promise<string[]> {
  if (backend !== 'rust') return run();
  try { await run(); } catch (error) {
    const message = String((error as Error).message);
    expect({ code: (error as { code?: string }).code, names: message.includes('findCrossEntityExactCandidates'), why: why.test(message) })
      .toEqual({ code: 'engine_capability_missing', names: true, why: true });
    throw error;
  }
  throw new Error(`Rust must refuse this remote shape (${why.source})`);
}

describe('C1 carry V1a: the remote lookup of stdio MCP remember hides what SQL hides', () => {
  parityTest('every served remote caller gets the same matches and notice, with excludePrivate set and unset', {
    methods: ['putPage', 'insertFact', 'insertFacts', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'findCrossEntityExactCandidates'],
  }, async (raw) => {
    const refusals: string[] = [];
    const engine = strict(raw, refusals);
    const { saved, names } = await seedPrivacy(engine);
    const callers: Record<string, () => Promise<Access>> = {
      stdio: async () => await remoteCallerAccess(raw, undefined, [], 'stdio') as unknown as Access,
      member: async () => ({ identity: ALICE, hidePrivate: true }),
      unrestricted: async () => ({ identity: ['member:bob-example'], hidePrivate: true, restricted: false }),
      granted: async () => ({ identity: ALICE, privateReadableSources: [SRC], hidePrivate: true }),
    };
    const out: Record<string, unknown> = {};
    for (const [caller, access] of Object.entries(callers)) {
      out[caller] = await withCallerAccess(await access() as never, async () => {
        const matches = await findCrossEntityDuplicates(engine, {
          sourceId: SRC, savedId: saved, fact: CLAIM, entitySlug: 'people/alice-example', visibility: 'private', remote: true,
        });
        const notice = matches.length === 0 ? null : crossEntityDuplicateNotice({ sourceId: SRC, savedId: 'saved', savedEntity: 'people/alice-example',
          matches: matches.map((m, i) => ({ ...m, id: i + 1 })) });
        return { matches: matches.map(m => names.get(m.id) ?? 'unknown'), notice: notice && { code: notice.code, why: notice.why },
          excludePrivateUnset: await remoteExact(engine, saved, names, { excludePrivate: false }) };
      });
    }
    const open = ['open-3', 'open-2', 'open-1'];
    expect(refusals).toEqual([]);
    expect(out).toMatchObject({
      stdio: { matches: open, notice: { code: 'cross_entity_duplicate' }, excludePrivateUnset: open },
      member: { matches: open, excludePrivateUnset: open },
      unrestricted: { matches: open, excludePrivateUnset: open },
      granted: { matches: ['c:private-entity', ...open], excludePrivateUnset: ['c:private-entity', ...open] },
    });
    return out;
  });

  parityTest('an owner-only source keeps its facts from a remote non-owner caller', {
    methods: ['insertFact', 'findCrossEntityExactCandidates'],
  }, async (raw, backend) => {
    const refusals: string[] = [];
    const engine = strict(raw, refusals);
    await createSource(raw, backend as never, 'vault', { owner_only: true });
    const names = new Map<number, string>();
    for (const who of ['bob', 'carol', 'dan']) {
      names.set((await engine.insertFact({ fact: CLAIM, entity_slug: `people/${who}-example`, source: 'mcp:remember', visibility: 'world' }, { source_id: 'vault' })).id as number, who);
    }
    const saved = (await engine.insertFact({ fact: CLAIM, entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'vault' })).id as number;
    const local = await remoteExact(engine, saved, names, { remote: false, excludePrivate: false, visibility: 'world' }, 'vault');
    const remote = await withCallerAccess(await remoteCallerAccess(raw, undefined, [], 'stdio') as never, async () => ({
      excludePrivate: await remoteExact(engine, saved, names, {}, 'vault'),
      excludePrivateUnset: await remoteExact(engine, saved, names, { excludePrivate: false }, 'vault'),
    }));
    expect({ refusals, local, remote }).toEqual({ refusals: [], local: ['dan', 'carol', 'bob'], remote: { excludePrivate: [], excludePrivateUnset: [] } });
    return { local, remote };
  });

  // Named limits: each shape below refuses on Rust before the store is read. `remember`'s lookup catches the refusal,
  // so a Rust brain prints no notice for it; a SQL arm answers the rows pinned here.
  const limits: Array<[string, Access, Record<string, unknown>, RegExp, string[]]> = [
    ['a remote member-page save', { identity: ALICE, hidePrivate: true }, { memberPageSlug: 'memory/members/alice-example' }, /remote member-page save/, []],
    ['a labelled-only caller', { identity: ALICE, hidePrivate: true, labelledOnly: true }, {}, /grants or lineage widen the policy/, []],
    ['a caller that meets a folder rule', { identity: ALICE, hidePrivate: true, satisfiedRuleIds: [`${SRC}:r-ruled`] }, {}, /grants or lineage widen the policy/, ['open-3', 'open-2', 'open-1']],
    ['a caller whose operator relaxed privacy', { hidePrivate: false }, { excludePrivate: false }, /grants or lineage widen the policy/, ['c:private-entity', 'open-3', 'open-2', 'open-1']],
    ['the brain owner', { identity: ALICE, hidePrivate: false, owner: true }, {}, /provenance floor the caller's fact policy does not imply/, ['c:private-entity', 'open-3', 'open-2', 'open-1']],
  ];
  for (const [shape, access, extra, why, sqlRows] of limits) {
    parityTest(`Rust refuses ${shape} by name`, { methods: ['putPage', 'insertFact', 'insertFacts', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'findCrossEntityExactCandidates'] }, async (raw, backend) => {
      const { saved, names } = await seedPrivacy(raw);
      const rows = await withCallerAccess(access as never, () => refusedOnRust(backend, () => remoteExact(raw, saved, names, extra), why));
      expect(rows).toEqual(sqlRows);
      return rows;
    });
  }
});

/** A unit vector in the first two axes of a 1536-wide embedding (the facts column width). */
function plane(x: number, y: number): Float32Array {
  const v = new Float32Array(1536);
  const n = Math.hypot(x, y);
  v[0] = x / n;
  v[1] = y / n;
  return v;
}

const MODEL = 'openai:text-embedding-3-small';

describe('C1 carry V1b: the near-duplicate stage of the cross-entity lookup', () => {
  // Fewer than 3 exact matches, so the lookup runs its semantic stage: it reads the saved row's stored embedding and
  // ranks the other entities' facts by cosine distance (cross-entity-duplicate.ts, the semantic `try`). Both reads went
  // through `executeRaw`, which a Rust brain refuses, and the stage's catch turned the refusal into "no near match".
  parityTest('names a near-identical fact of another entity from the stored embeddings, with no refusal', {
    methods: ['insertFact', 'expireFact', 'findCrossEntityExactCandidates', 'readFactEmbeddingForDuplicate', 'findCrossEntitySemanticCandidates'],
    // Merged tree: the SQL candidate read carries master's GST-6699 coarse distance ceiling
    // (engine-sql/cross-entity-duplicate.ts COARSE_DISTANCE_CEILING), so 'far' is not a candidate there. The Rust member
    // has no ceiling yet and still returns 'far' (carry finding). The lookup's 0.92 floor drops 'far' on every arm, so
    // the notice is the same; only the candidate read differs. When the Rust member gets the ceiling, this marker comes
    // off and the pin below becomes 5 compared.
    rustKnownGap: { reason: 'carry: the Rust findCrossEntitySemanticCandidates has no GST-6699 coarse distance ceiling', error: /"far"/ },
  }, async (raw) => {
    const refusals: string[] = [];
    const engine = strict(raw, refusals);
    const names = new Map<number, string>();
    const save = async (label: string, fact: string, entity_slug: string | null, embedding: Float32Array | null,
      extra: Record<string, unknown> = {}) => {
      const id = (await engine.insertFact({ fact, entity_slug, source: 'mcp:remember', visibility: 'world', embedding,
        embedding_model: embedding ? MODEL : null, ...extra } as never, { source_id: SRC })).id as number;
      names.set(id, label);
      return id;
    };
    const SAVED = 'Always respond with brief bullet summaries.';
    await save('near', 'Always reply using short bullet summaries.', 'people/alice-example', plane(1, 0.12));
    await save('near-2', 'Always answer in brief bullet summaries.', 'projects/gamma-example', plane(1, 0.35));
    // No entity, so its withdrawal subject is `*`: only the fingerprint part keeps its withdrawal from covering the save.
    await save('near-no-entity', 'Always respond using brief bullet summaries.', null, plane(1, 0.2));
    await save('negated', 'Never reply using short bullet summaries.', 'projects/beta-example', plane(1, 0.1));
    await save('far', 'Keeps a paper notebook for meetings.', 'people/carol-example', plane(0, 1));
    await save('other-model', 'Always reply in short bullet summaries.', 'people/dan-example', plane(1, 0.1),
      { embedding_model: 'other:model' });
    await save('no-embedding', 'Always reply with short bullet summaries.', 'people/erin-example', null);
    await save('same-entity', 'Always reply using short bullet summaries!', 'projects/alpha-example', plane(1, 0.1));
    await save('private', 'Always reply using brief bullet summaries.', 'people/gina-example', plane(1, 0.1), { visibility: 'private' });
    await save('audit', 'Always reply using brief bullet points.', 'people/hal-example', plane(1, 0.1),
      { source: 'cli:extract-conversation-facts:terminal:v2' });
    const gone = await save('expired', 'Always reply using brief bullet lists.', 'people/ivy-example', plane(1, 0.1));
    await engine.expireFact(gone);
    await save('exact', SAVED, 'people/jo-example', plane(1, 0.1));
    const saved = await save('saved', SAVED, 'projects/alpha-example', plane(1, 0.1));
    const bare = await save('saved-bare', SAVED, 'projects/delta-example', null);
    const lookup = (savedId: number, entitySlug: string) => findCrossEntityDuplicates(engine, {
      sourceId: SRC, savedId, fact: SAVED, entitySlug, visibility: 'world', remote: false,
    });
    const label = (ms: Awaited<ReturnType<typeof findCrossEntityDuplicates>>) => ms.map(m => ({ ...m, id: names.get(m.id) ?? 'unknown' }));
    const stored = async (sourceId: string, id: number) => {
      const row = await engine.readFactEmbeddingForDuplicate(sourceId, id);
      return row && { model: row.embedding_model, dims: parseEmbedding(row.embedding)?.length ?? null };
    };
    const out = {
      withEmbedding: label(await lookup(saved, 'projects/alpha-example')),
      withoutEmbedding: label(await lookup(bare, 'projects/delta-example')),
      // stdio MCP remember: a remote private save still ranks only the world rows a remote caller reads.
      remote: await withCallerAccess(await remoteCallerAccess(raw, undefined, [], 'stdio') as never, async () => label(
        await findCrossEntityDuplicates(engine, { sourceId: SRC, savedId: saved, fact: SAVED, entitySlug: 'projects/alpha-example',
          visibility: 'private', remote: true }))),
      // The saved row's stored embedding is read in its own source while it is active, else null.
      stored: { saved: await stored(SRC, saved), bare: await stored(SRC, bare), otherSource: await stored('src-b', saved),
        expired: await stored(SRC, gone) },
      // The candidate read itself: every comparable world row of another entity, before the lookup's floor and veto
      // (sorted, since Postgres leaves rows at an equal distance in no set order).
      candidates: (await engine.findCrossEntitySemanticCandidates({ sourceId: SRC, savedId: saved, fact: SAVED,
        entitySlug: 'projects/alpha-example', visibility: 'world', remote: false, excludePrivate: false, memberPageSlug: null,
        embeddingModel: MODEL, embedding: plane(1, 0.1) })).map(r => names.get(Number(r.id)) ?? 'unknown').sort(),
      refusals,
    };
    expect(out.refusals).toEqual([]);
    expect(out.candidates).toEqual(['exact', 'near', 'near-2', 'near-no-entity', 'negated']);
    expect(out.stored).toEqual({ saved: { model: MODEL, dims: 1536 }, bare: { model: null, dims: null }, otherSource: null, expired: null });
    expect(out.remote).toEqual(out.withEmbedding);
    // The saved row with an embedding: the two exact copies, then the near-identical ones nearest first. A negated
    // claim, a far vector, another model, no vector, the same entity, a private, audit or expired row never match.
    expect(out.withEmbedding.map(m => [m.id, m.match, m.withdrawalCoversSurvivor ?? false])).toEqual([
      ['saved-bare', 'exact', false], ['exact', 'exact', false], ['near', 'near_duplicate', false],
      ['near-no-entity', 'near_duplicate', false], ['near-2', 'near_duplicate', false],
    ]);
    // A saved row with no stored embedding stops after the exact stage.
    expect(out.withoutEmbedding.map(m => [m.id, m.match])).toEqual([['saved', 'exact'], ['exact', 'exact']]);
    return out;
  });
});

test('the Rust arm compares the served cases and refuses each named limit', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-cross-entity-duplicate.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 5, diverged: 0 });
});
