/**
 * BrainEngine parity: the facts that delta delivers, with the provenance each carries.
 *
 * 1. Protects: on every engine arm, delta's facts arm reads the facts under the eligibility policy it passes to
 *    listFactsKeyset and delivers them (no `degraded_reason`), and delta reports each delivered fact's
 *    stored source as `provenance` (ops/facts.ts withProvenance), never null for a stored source.
 * 2. Fails on: the Rust engine, today (Astra audit part9-395): store-members/facts.ts LIST_OPTIONS refuses the
 *    `eligibility` option turn-context.ts passes (delta's facts arm ends `failed`, degraded_reason `facts`), and
 *    withProvenance reads through `executeRaw`, which Rust refuses, so its fail-soft catch turns every provenance
 *    into null. The SQL arms are green.
 * 3. Existing coverage: test/context-pack-fact-traceability.test.ts pins delta and context_pack provenance on PGLite only; no
 *    parity case calls delta, listFactProvenance or listFactsKeyset with an eligibility policy.
 * 4. Seam: the op handlers are called in process with a minimal context; ids never compare across arms.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** Fixture: call op `name`'s handler as a local (trusted) or remote caller of `default`. */
async function callOp(engine: BrainEngine, name: string, params: Record<string, unknown>, remote: boolean) {
  const op = operations.find(o => o.name === name)!;
  const ctx = { engine, config: { engine: engine.kind }, remote, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } };
  return op.handler(ctx as never, params) as Promise<Record<string, unknown>>;
}

const seed = (engine: BrainEngine, fact: string, source: string, entity: string | null = null) =>
  engine.insertFact({ fact, entity_slug: entity, visibility: 'world', source, embedding: null } as NewFact, { source_id: 'default' });

describe('engine parity: the eligibility policy of delta\'s facts read', () => {
  // Value: protects=listFactsKeyset takes the eligibility option delta passes (turn-context.ts, `{ floor }`) and lists the
  // same facts as the SQL engines; fails_when=an arm refuses the option or lists other rows; why_new=Astra audit
  // part9-395, the Rust list options have no `eligibility`; seam=none; no_claim=a floor that hides a trust tier
  parityTest('listFactsKeyset with the eligibility option delta passes lists the same facts', {
    methods: ['insertFact', 'listFactsKeyset'],
  }, async (engine) => {
    await seed(engine, 'alpha fact', 'mcp:remember');
    await seed(engine, 'beta fact', 'cli:import');
    const rows = await engine.listFactsKeyset('default', null, { activeOnly: true, limit: 10, eligibility: { floor: undefined } });
    const got = rows.map(r => r.fact);
    expect(got).toEqual(['alpha fact', 'beta fact']);
    return got;
  });
});

describe('engine parity: the provenance of the facts delta delivers', () => {
  // Value: protects=delta delivers its facts, each with the stored source as provenance, with no arm degraded; fails_when=the
  // facts arm fails, or provenance is null where a source is stored; why_new=Astra audit part9-395, the provenance read of
  // withProvenance runs through executeRaw and its fail-soft catch hides the refusal; seam=none; no_claim=remote redaction
  parityTest('delta delivers each fact with its stored provenance and no degraded arm', {
    methods: ['insertFact', 'listFactsKeyset'],
  }, async (engine) => {
    await seed(engine, 'alpha fact', 'mcp:remember');
    await seed(engine, 'beta fact', 'cli:import');
    const body = await callOp(engine, 'delta', { since: '2000-01-01T00:00:00Z' }, false);
    const got = {
      degraded: body.degraded_reason ?? null,
      facts: (body.facts as Array<Record<string, unknown>>).map(f => ({ fact: f.fact, provenance: f.provenance })),
    };
    expect(got).toEqual({ degraded: null, facts: [{ fact: 'alpha fact', provenance: 'mcp:remember' }, { fact: 'beta fact', provenance: 'cli:import' }] });
    return got;
  });

  // Value: protects=the provenance member lists each fact of the source once, by id, with its stored source, on every arm
  // (ops/facts.ts withProvenance reads provenance through it, not through executeRaw); fails_when=the member is held or
  // refused, or lists another source's fact or a missing id; why_new=Astra audit part9-395, listFactProvenance is held on
  // Rust (members/facts.ts); seam=none; no_claim=redaction of the source text
  parityTest('listFactProvenance lists the stored source of each fact of the source, by id', {
    methods: ['insertFact', 'listFactProvenance'],
  }, async (engine) => {
    const alpha = (await seed(engine, 'alpha fact', 'mcp:remember')).id;
    const beta = (await seed(engine, 'beta fact', 'cli:import')).id;
    const rows = await engine.listFactProvenance('default', [beta, alpha, beta, 999_999]);
    const got = rows.map(r => ({ source: r.source, mine: [alpha, beta].includes(Number(r.id)) }));
    expect(got).toEqual([{ source: 'mcp:remember', mine: true }, { source: 'cli:import', mine: true }]);
    expect(await engine.listFactProvenance('default', [])).toEqual([]);
    return got;
  });
});

// Part 8.6 pin: every case is served on the Rust engine; a typed refusal or a caught one there is the regression.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/delta-facts-provenance.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
