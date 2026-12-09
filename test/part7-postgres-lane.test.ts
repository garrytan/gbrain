import { expect, test } from 'bun:test';
import { postgresLanes } from '../scripts/check-postgres-lane-coverage.ts';

// These 19 arms entered in the first fact cut. Prerequisite arms retain their separate disposition.
const owned = [
  'access-member-reads', 'access-sort-order', 'captured-record-fact-reads', 'fact-future-order',
  'fact-insert-guard', 'fact-page-delete', 'fact-pool-widening', 'fact-recall-pool-widening',
  'fact-relink-attempts', 'fact-relink-writes', 'fact-trajectory-widening', 'fact-update-guard',
  'facts-conversation-sites', 'facts-cycle-sites', 'facts-cycle', 'facts-purge', 'facts-quoted',
  'facts-rest-sites', 'facts-unique-violation',
];
test('every part7 first-cut PostgreSQL arm has an executable lane', () => {
  const lanes = postgresLanes();
  expect(owned.filter(name => !lanes.has(`test/engine-parity/${name}.test.ts`))).toEqual([]);
});
