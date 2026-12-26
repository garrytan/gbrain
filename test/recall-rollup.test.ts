/** `gbrain recall --rollup`: `computeRollup` counts facts per entity over exactly the rows it is given. */

import { describe, test, expect } from 'bun:test';
import { computeRollup } from '../src/commands/recall.ts';
import type { FactRow } from '../src/core/engine.ts';

function fact(entity_slug: string | null, id = 0): FactRow {
  return {
    id,
    source_id: 'default',
    entity_slug,
    fact: 'test',
    kind: 'fact',
    visibility: 'private',
    notability: 'medium',
    context: null,
    valid_from: new Date(0),
    valid_until: null,
    expired_at: null,
    superseded_by: null,
    consolidated_at: null,
    consolidated_into: null,
    source: 'test',
    source_session: null,
    confidence: 0.5,
    embedding: null,
    embedded_at: null,
    created_at: new Date(0),
  };
}

describe('computeRollup — top five entities', () => {
  test('counts entities across the entire input', () => {
    const rows: FactRow[] = [];
    for (let i = 0; i < 60; i++) rows.push(fact('people/alice', 1000 + i));
    for (let i = 0; i < 50; i++) rows.push(fact('people/bob', 2000 + i));
    for (let i = 0; i < 30; i++) rows.push(fact('people/charlie', 3000 + i));
    for (let i = 0; i < 10; i++) rows.push(fact(`people/other-${i}`, 4000 + i));
    expect(rows.length).toBe(150);

    const top = computeRollup(rows);
    expect(top.length).toBe(5);
    expect(top[0]).toEqual({ entity_slug: 'people/alice', count: 60 });
    expect(top[1]).toEqual({ entity_slug: 'people/bob', count: 50 });
    expect(top[2]).toEqual({ entity_slug: 'people/charlie', count: 30 });
    expect(top.slice(3)).toEqual([{ entity_slug: 'people/other-0', count: 1 }, { entity_slug: 'people/other-1', count: 1 }]);
  });

  test('skips facts with null entity_slug (does not turn into a "(no entity)" bucket)', () => {
    const rows: FactRow[] = [
      fact('e/a', 1),
      fact(null, 2),
      fact('e/a', 3),
      fact(null, 4),
      fact('e/b', 5),
    ];
    const top = computeRollup(rows);
    expect(top).toEqual([
      { entity_slug: 'e/a', count: 2 },
      { entity_slug: 'e/b', count: 1 },
    ]);
  });

  test('ties broken by slug alphabetically (stable output)', () => {
    const rows: FactRow[] = [
      fact('e/zebra', 1),
      fact('e/alpha', 2),
      fact('e/zebra', 3),
      fact('e/alpha', 4),
    ];
    const top = computeRollup(rows);
    expect(top.length).toBe(2);
    // Both have count 2; alphabetical tie-break puts 'e/alpha' first.
    expect(top[0].entity_slug).toBe('e/alpha');
    expect(top[1].entity_slug).toBe('e/zebra');
  });

  test('empty input returns empty array', () => {
    expect(computeRollup([])).toEqual([]);
  });

  test('input with only null entity_slug returns empty array', () => {
    expect(computeRollup([fact(null), fact(null)])).toEqual([]);
  });
});
