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
 *    trust-floor shapes and the notice text; a plain test pins that the Rust member refuses a remote caller before it
 *    reads anything (remote writes stop earlier, at owner-ipc/client.ts, so no remote lookup reaches it today).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { findCrossEntityDuplicates } from '../../src/core/facts/cross-entity-duplicate.ts';
import { crossEntityDuplicateNotice } from '../../src/core/interop-notices.ts';
import { findCrossEntityExactCandidates as rustMember } from '../../src/core/rust-engine/store-members/c1-carry-reads.ts';
import { parityArms } from './harness.ts';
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

test('the Rust member refuses a remote caller before it reads the store', async () => {
  const brain = new Proxy({}, { get(_t, prop) { throw new Error(`the store was read: ${String(prop)}`); } });
  const refused = await (rustMember as (b: unknown, q: unknown) => Promise<unknown>)(brain, {
    sourceId: SRC, savedId: 1, fact: CLAIM, entitySlug: null, visibility: 'world', remote: true, excludePrivate: true, memberPageSlug: null,
  }).then(() => null, (error: unknown) => error as { code?: string; message?: string });
  expect(refused?.code).toBe('engine_capability_missing');
  expect(refused?.message).toContain('findCrossEntityExactCandidates (a remote caller)');
});
