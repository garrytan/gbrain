/** #10648: a twin whose own slug path is the origin file itself (trailing-hyphen stem) is not another document's path. */
import { describe, expect, test } from 'bun:test';
import { decideOriginTwins, type OriginClaimant } from '../src/core/persistence/origin-twins.ts';

const page = (id: number, slug: string): OriginClaimant =>
  ({ id, slug, revision: '1', body_hash: 'same', fm_id: null, private: false, restricted: false, trust_tier: 'owner' });
const decide = (claimants: OriginClaimant[], occupied: string[]) =>
  decideOriginTwins({ sourcePath: 'notes/a-b-.md', claimants, fileId: null, slugPathOccupied: slug => occupied.includes(slug) });

describe('#10648 twin slug path occupied by the origin file itself', () => {
  test('raw-stem twin resolves into the derived-slug survivor', () => {
    const v = decide([page(1, 'notes/a-b-'), page(2, 'notes/a-b')], ['notes/a-b-']);
    expect(v.verdict).toBe('resolve');
  });
  test('a file at an unrelated twin slug path still holds', () => {
    const v = decide([page(1, 'notes/a-b-copy'), page(2, 'notes/a-b')], ['notes/a-b-copy']);
    expect(v.verdict === 'hold' && v.reason).toBe('twin_slug_path_occupied');
  });
});
