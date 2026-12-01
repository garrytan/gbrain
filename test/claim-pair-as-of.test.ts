/**
 * The pinned as-of pair claim-conflict fixtures use (test/helpers/claim-pair-as-of.ts).
 *
 * 1. Protects: learning-ledger and learning-decide find their keyless claim conflict on any day, the 1st of a month and
 *    Jan 1 included.
 * 2. Fails when: the pair is moved to dates in two buckets of some cadence, or back to a now()-relative shape, which on
 *    the 1st of a month puts a monthly claim from yesterday in last month's bucket.
 * 3. Real seams: claimBucket, the TS twin of the claimBucketSql the conflict pass joins on.
 */
import { describe, expect, test } from 'bun:test';
import { claimBucket } from '../src/core/facts/typed-claim.ts';
import { SAME_BUCKET_AS_OF } from './helpers/claim-pair-as-of.ts';

const PERIODS = ['monthly', 'quarterly', 'yearly', 'annual', 'weekly', null];
const BOUNDARY_CLOCKS = ['2026-12-01T00:00:30.000Z', '2027-01-01T00:00:30.000Z', '2027-03-01T00:00:30.000Z', '2027-04-01T00:00:30.000Z'];
const DAY_MS = 86_400_000;

describe('claim-conflict fixture as-of pair', () => {
  test('the pinned pair shares one bucket at every cadence, older first', () => {
    expect(Date.parse(SAME_BUCKET_AS_OF.older)).toBeLessThan(Date.parse(SAME_BUCKET_AS_OF.newer));
    for (const period of PERIODS) expect([period, claimBucket(period, SAME_BUCKET_AS_OF.older)]).toEqual([period, claimBucket(period, SAME_BUCKET_AS_OF.newer)]);
  });

  for (const clock of BOUNDARY_CLOCKS) {
    test(`on ${clock} a pair from yesterday and now splits by month, and the pinned pair does not`, () => {
      const now = Date.parse(clock);
      expect(claimBucket('monthly', new Date(now - DAY_MS))).not.toBe(claimBucket('monthly', new Date(now)));
      expect(Date.parse(SAME_BUCKET_AS_OF.newer)).toBeLessThan(now);
      expect(claimBucket('monthly', SAME_BUCKET_AS_OF.older)).toBe(claimBucket('monthly', SAME_BUCKET_AS_OF.newer));
    });
  }
});
