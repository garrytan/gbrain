/**
 * C1 carry parity: the saved facts `search` and `query` report beside their rows (search/saved-facts-match.ts
 * matchingSavedFacts), on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for one query, every arm returns the same saved facts in the same order with the same `corrected_by`
 *    labels: most matched words first, then newest by `COALESCE(valid_from, created_at)`, so an undated fact (a
 *    `remember` write) ranks as of when it was saved and a correction saved undated corrects an older dated fact.
 *  - Regression: the keyword scan and the name-head stems ran through `executeRaw`, which the Rust engine refuses, so
 *    on a Rust brain the saved-facts block was always empty and stderr printed `Saved-facts match failed`.
 *  - Why existing coverage misses it: test/engine-parity/saved-match-direct.test.ts calls the typed member, not the
 *    caller; test/search-saved-facts-match.test.ts runs on PGLite only.
 *  - Seam: none. Real engines and the typed members.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure (the caller catches its own read errors, so the
 * proxy records every refusal and the completion check fails on any), and every selected arm must reach each member.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { seedSavedFacts } from './saved-facts-fixture.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { RETRACTION } from '../../src/core/search/retraction-cues.ts';
import { matchingSavedFacts, type SavedFactMatches } from '../../src/core/search/saved-facts-match.ts';

const { parityTest } = parityArms(testBackends());
const reached = new Set<string>();
const refused: string[] = [];

/** The engine, with each member call recorded as reached on success and each typed refusal recorded as a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refused.push(`${backend}:${prop}`);
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  expect(refused).toEqual([]);

});

const at = (iso: string) => new Date(iso);

async function seed(raw: BrainEngine): Promise<void> {
  const fact = (text: string, validFrom: Date | null, entity: string | null = null) =>
    raw.insertFact({ fact: text, source: 'fixture', entity_slug: entity, ...(validFrom ? { valid_from: validFrom } : {}) }, { source_id: 'default' });
  // Dated posts with a correction and an acknowledgement saved at the same time as the correction.
  await fact('Quellin Freight renews at 30 seats.', at('2026-05-01T09:00:00Z'));
  await fact('Correction: Quellin Freight is at 24 seats, ignore the 30.', at('2026-05-02T09:00:00Z'));
  await fact('Thanks for the correction, noted: Quellin Freight at 24 seats.', at('2026-05-02T09:00:00Z'));
  // A dated post and a correction saved undated (as `remember` saves): the correction is newer by when it was saved.
  await fact('Orbix Home Goods renews at 52 seats.', at('2026-09-02T09:00:00Z'));
  await fact('Correction: the signed Orbix renewal says 46 seats, ignore the 52.', null);
  // Undated and dated facts matching the same words: an undated fact ranks by when it was saved, a future-dated one later.
  await fact('Oil the bike chain every month.', at('2026-03-01T12:00:00Z'));
  await fact('The bike chain needs oil after rain.', null);
  await fact('The bike chain oil arrives next spring.', at('2099-04-01T12:00:00Z'));
}

/** What the caller returns, with the serial ids and the save times (which differ per arm) left out: corrections name facts by text. */
function shape(out: SavedFactMatches) {
  const text = new Map(out.facts.map(f => [f.id, f.fact]));
  return out.facts.map(f => ({
    fact: f.fact, entity_slug: f.entity_slug, kind: f.kind, valid_from: f.valid_from === null ? null : new Date(f.valid_from).toISOString(),
    source: f.source, source_id: f.source_id, visibility: f.visibility, attributed_to: f.attributed_to ?? null,
    corrected_by: f.corrected_by === undefined ? 'none' : text.get(f.corrected_by) ?? 'missing',
    collapsed_count: f.collapsed_count ?? null,
  }));
}

async function match(raw: BrainEngine, backend: string, query: string) {
  const warn = spyOn(console, 'warn');
  try {
    reached.clear();
    const ctx = { engine: strict(raw, backend), remote: false, sourceId: 'default', emitResponseMeta: () => {} } as unknown as OperationContext;
    const out = shape(await matchingSavedFacts(ctx, {}, query));
    expect(warn.mock.calls.map(a => String(a[0])).filter(m => m.includes('Saved-facts match failed'))).toEqual([]);
    if (backend === 'rust') {
      expect(reached.has('rust:matchSavedFacts')).toBe(true);
      if (query !== 'bike chain oil' && query !== 'fixture alpha') expect(reached.has('rust:matchHeadStems')).toBe(true);
    }
    return out;
  } finally {
    warn.mockRestore();
  }
}

describe('C1 carry: saved facts match', () => {
  parityTest('a dated correction moves the fact it corrects below it on every arm', {
    methods: ['insertFact'],
  }, async (raw, backend) => {
    await seed(raw);
    const facts = await match(raw, backend, 'Quellin seats renewal');
    expect(facts.map(f => [f.fact, f.corrected_by])).toEqual([
      ['Thanks for the correction, noted: Quellin Freight at 24 seats.', 'none'],
      ['Correction: Quellin Freight is at 24 seats, ignore the 30.', 'none'],
      ['Quellin Freight renews at 30 seats.', 'Thanks for the correction, noted: Quellin Freight at 24 seats.'],
    ]);
    return facts;
  });

  parityTest('a correction saved undated corrects an older dated fact on every arm', {
    methods: ['insertFact'],
  }, async (raw, backend) => {
    await seed(raw);
    const facts = await match(raw, backend, 'Orbix renewal seats');
    expect(facts.map(f => [f.fact, f.corrected_by])).toEqual([
      ['Correction: the signed Orbix renewal says 46 seats, ignore the 52.', 'none'],
      ['Orbix Home Goods renews at 52 seats.', 'Correction: the signed Orbix renewal says 46 seats, ignore the 52.'],
    ]);
    return facts;
  });

  parityTest('an undated fact ranks by when it was saved, between dated ones, on every arm', {
    methods: ['insertFact'],
  }, async (raw, backend) => {
    await seed(raw);
    const facts = await match(raw, backend, 'bike chain oil');
    expect(facts.map(f => f.fact)).toEqual([
      'The bike chain oil arrives next spring.',
      'The bike chain needs oil after rain.',
      'Oil the bike chain every month.',
    ]);
    return facts;
  });

  parityTest('saved facts caller preserves mixed microsecond ordering on every arm', { methods: ['matchSavedFacts'] }, async (raw, backend) => {
    await seedSavedFacts(raw, backend, true);
    // SQL callers deliberately retain their raw query; use the member as a second observation on every arm.
    expect((await raw.matchSavedFacts({sources:['default'],terms:['fixture','alpha'],pats:[null,null],cue: String.raw`\m(correction|${RETRACTION})\M`,supersede:false,excludePrivate:false,worldOnly:false})).map(r => r.fact)).toEqual(['Fixture alpha dated tied','Fixture alpha newer','Fixture alpha dated middle','Fixture alpha older']);
    const facts = await match(raw, backend, 'fixture alpha');
    expect(facts.map(f => f.fact)).toEqual(['Fixture alpha dated tied','Fixture alpha newer','Fixture alpha dated middle','Fixture alpha older']);
    return facts;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-saved-facts.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
