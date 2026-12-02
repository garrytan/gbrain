/**
 * The guest marks read when the brain refuses it to the caller (multi-user lane L3, slice g1; coordinator ruling
 * EMBER-L3-g1-cap:1313-PST, note 3b).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: loadGuestMarks (guests/marker.ts) fails the read when the engine refuses the marks read with
 *    `permission_denied` (a served brain refuses the whole read when one page id names a page the caller may not read:
 *    rust-engine/served/remote-member-policy.ts PAGE_ID_GUARDS), as it does for a capability refusal. Any other failed
 *    read still answers no marks, so those rows read unattributed.
 *  - Regression: the refusal was swallowed, so guest words came back with no guest mark and no error.
 *  - Why existing coverage misses it: no test calls loadGuestMarks with an engine that refuses the read.
 *  - Seam: a fake engine with only `readGuestMarks` (the function's own parameter type). Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { loadGuestMarks } from '../src/core/guests/marker.ts';
import { opError } from '../src/core/ops/contract.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';

const failing = (err: Error) => ({ readGuestMarks: async () => { throw err; } });
const MARK = { page_id: 7, sender_label: 'Eve', group_slug: 'guests', audience_member: 'alice-example', saved_at: '2026-11-01T00:00:00Z',
  writer_kind: 'token', writer_id: 'guest-token', promoted: false };

describe('loadGuestMarks when the marks read fails', () => {
  test('a read the brain refuses to the caller (permission_denied) fails the load', async () => {
    const refused = opError('permission_denied', 'The guest marks read was refused: 1 of the ids name no page the caller may read, so nothing was read.',
      'A remote caller reads only pages it may read; this is a client bug if it repeats.', { reason: 'read_out_of_scope' });
    await expect(loadGuestMarks(failing(refused), [7])).rejects.toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope' });
  });

  test('a capability refusal still fails the load', async () => {
    await expect(loadGuestMarks(failing(capabilityMissing('pages', 'readGuestMarks')), [7])).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('any other failed read answers no marks', async () => {
    expect((await loadGuestMarks(failing(new Error('connection reset')), [7])).size).toBe(0);
  });

  test('a read that answers gives the marks', async () => {
    const got = await loadGuestMarks({ readGuestMarks: async () => [MARK] }, [7, 7]);
    expect([...got.entries()]).toEqual([[7, { sender: 'Eve', group: 'guests', audience_member: 'alice-example', saved_at: '2026-11-01', promoted: false, writer: 'token:guest-token' }]]);
  });
});
