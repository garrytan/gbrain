/**
 * The remote filter over belief history rows (remoteVisibleBeliefRows) drops a link row whose key is not a link key and keeps going.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the filter that every remote reader applies over the rows a store sent answers the rows a caller may read. A link or link
 *    transition row whose subject key does not parse as a link key names pages that cannot be checked, so the row is dropped (the same
 *    fail-closed rule the stores apply); it never fails the read of the rows around it.
 *  - Regression: the filter parsed each link key with an unguarded JSON.parse and spread its parts, so one key that was not JSON, not a
 *    list, or a transition with no inner link threw and no row of the page was answered.
 *  - Why existing coverage misses it: the stores hide such a row first, so no engine-level test sends one through the filter.
 *  - Seam: the filter is called directly with plain rows and a lookup that knows one visible lifetime.
 */
import { describe, expect, test } from 'bun:test';
import { remoteVisibleBeliefRows } from '../src/core/belief/history.ts';

const OPEN = '00000000-0000-4000-8000-0000000000d1';
const SHUT = '00000000-0000-4000-8000-0000000000d2';
const engine = { listVisibleBeliefLifetimes: async (ids: readonly string[]) => ids.filter(id => id === OPEN) };

const link = (id: number, kind: string, subject_key: string) => ({
  id, visibility: 'world', later_private: false, take_holder: null, page_lifetime: OPEN, stream_visible: true, subject_kind: kind, subject_key, event_type: kind === 'link' ? 'link.asserted' : 'link.transition_added', value: null, cause: { op: 'put_page' },
  value_hash: null, prior_hash: null, state_hash: 'h',
});

describe('remoteVisibleBeliefRows over link rows', () => {
  test('a link key that is not a link key drops its row and the rows around it are still answered', async () => {
    const good = link(1, 'link', JSON.stringify(['l', `L:${OPEN}`, `L:${OPEN}`, 'mentions', null, null]));
    const closed = link(2, 'link', JSON.stringify(['l', `L:${OPEN}`, `L:${SHUT}`, 'mentions', null, null]));
    const bad = [
      link(3, 'link', 'not json'),
      link(4, 'link', 'null'),
      link(5, 'link', '5'),
      link(6, 'link', '{"0":"l"}'),
      link(7, 'link_transition', JSON.stringify(['lt'])),
      link(8, 'link_transition', JSON.stringify(['lt', 'L:' + OPEN, 'closed', null, 'p'])),
      link(9, 'link', JSON.stringify(['l', 5, `L:${OPEN}`, 'mentions', null, null])),
    ];
    const kept = await remoteVisibleBeliefRows(engine, [good, closed, ...bad], ['world']);
    expect(kept.map(r => r.id)).toEqual([1]);
  });
});
