/**
 * As-of instants for a fixture that needs two typed claims in one conflict bucket: older first, on one UTC day, at a fixed
 * date in the past. A pair built relative to now() splits across a calendar boundary on the 1st of a month, quarter or
 * year (a monthly claim as of Nov 30 and one as of Dec 1 sit in two buckets, by design), so claim-conflict fixtures pin
 * their as-of here instead. test/claim-pair-as-of.test.ts proves the pair shares a bucket at every cadence.
 */
export const SAME_BUCKET_AS_OF = { older: '2026-06-17T09:00:00.000Z', newer: '2026-06-17T10:00:00.000Z' } as const;
