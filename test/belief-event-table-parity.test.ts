/**
 * The two stores read one allowlist of belief events (slice g3, review pass 7).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the TypeScript table (src/core/engine-sql/belief-event-table.ts) and the table the Rust store parses
 *    (rust/crates/gbrain-store/src/trust/belief_history/table.rs) are the same text, so a remote read keeps and hides the same events
 *    on either store.
 *  - Regression: a field added to one table and not the other would make the stores disagree about what a remote caller may read.
 *  - Why existing coverage misses it: the parity files compare reads of fixtures, which name only the fields their author thought of.
 *  - Seam: none. It reads the two source files.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BELIEF_EVENT_TABLE, parseBeliefEventTable } from '../src/core/engine-sql/belief-event-table.ts';

const RUST = join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'trust', 'belief_history', 'table.rs');
const rustText = (): string => {
  const src = readFileSync(RUST, 'utf8');
  const starts = [...src.matchAll(/const TABLE: &str = r##"/g)];
  expect(starts).toHaveLength(1);
  const from = starts[0]!.index! + starts[0]![0].length;
  const to = src.indexOf('"##;', from);
  expect(to).toBeGreaterThan(from);
  return src.slice(from, to);
};

describe('the belief event table is one text in both stores', () => {
  test('the Rust table is the TypeScript table, character for character', () => {
    expect(rustText()).toBe(BELIEF_EVENT_TABLE);
  });

  test('the table parses, and lists the kinds a remote read must hide or strip', () => {
    const table = parseBeliefEventTable(BELIEF_EVENT_TABLE);
    expect(table.size).toBeGreaterThan(40);
    const page = table.get('page page.renamed');
    expect(page).toBeDefined();
    for (const field of ['old_slug', 'new_slug']) expect(page!.value.get(field)?.cls).toBe('slug');
    expect(page!.value.get('absorbed_lifetime')?.cls).toBe('lifetime');
    expect(table.has('page trust.retiered#summary')).toBe(true);
  });
});
