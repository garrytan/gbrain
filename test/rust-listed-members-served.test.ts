/**
 * A member the Rust engine's tables name must be a member this build serves. The writer gate's read and write sets
 * (rust-engine/member-access.ts) and the two purge pre-write lists (persistence/purge-path-members.ts,
 * persistence/fact-purge-path-members.ts) name members by string, so a member whose store is not in this build can be
 * named without being served. The gate sets must name served members only. A purge list may still name a member this
 * build does not serve, but only as a declared stop: it carries `stop`, so the pre-write check refuses on it and the
 * refusal says why, and a served member carries none.
 */
import { describe, expect, test } from 'bun:test';
import { READ_MEMBERS, SELF_ADMITTED_MEMBERS, WRITE_MEMBERS } from '../src/core/rust-engine/member-access.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { PURGE_PATH, type PurgePathEntry } from '../src/core/persistence/purge-path-members.ts';
import { FACT_PURGE_PATH } from '../src/core/persistence/fact-purge-path-members.ts';

const isServed = (member: string): boolean => (RUST_ENGINE_MEMBERS as Record<string, string>)[member] === 'implemented' || member in STORE_MEMBERS;
const memberEntries = (path: readonly PurgePathEntry<string>[]) => path.filter((entry) => 'member' in entry) as Array<Extract<PurgePathEntry<string>, { member: string }>>;

describe('members named by the Rust engine tables are served', () => {
  test('the writer gate sets name served members only', () => {
    const unserved = [...READ_MEMBERS, ...WRITE_MEMBERS, ...SELF_ADMITTED_MEMBERS].filter((member) => !isServed(member));
    expect(unserved).toEqual([]);
  });

  test.each([['the page purge list', PURGE_PATH], ['the fact purge list', FACT_PURGE_PATH]] as const)(
    '%s names a member this build does not serve only as a declared stop',
    (_name, path) => {
      const entries = memberEntries(path);
      expect(entries.length).toBeGreaterThan(0);
      const silentlyUnserved = entries.filter((entry) => !isServed(entry.member) && !entry.stop).map((entry) => entry.member);
      const stoppedButServed = entries.filter((entry) => isServed(entry.member) && entry.stop).map((entry) => entry.member);
      expect({ silentlyUnserved, stoppedButServed }).toEqual({ silentlyUnserved: [], stoppedButServed: [] });
    },
  );
});
