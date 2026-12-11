/**
 * The owner's stored-slug claim check (served/stored-slug-claim.ts; EMBER-mu-1c N1 + CARBON-1).
 *
 * 1. Protects: the claim covers only the write members that read the stored-slug scope, each read from its exact
 *    slots (putPage's options are args[2], never args[1]); reads and unlisted members never read a page; a member
 *    claim limits the check to its write source before any read; the read runs under the caller's member claim; and
 *    lockPageKeys holds only when every key of the claimed slug names a live page.
 * 2. Fails on: a check that takes the source from the first object argument (a hostile PageInput chooses it), one that
 *    probes a source outside the member claim (an existence oracle), one that reads without the caller's remote mark,
 *    one that probes for a read, or one that checks
 *    only the first lock key, one that takes an empty source id as a source, or one that accepts a page read back from
 *    another source than the one it asked.
 * 3. Seam: the engine's readPageSnapshot, replaced by a recorder over a fixed set of live rows.
 */
import { describe, expect, test } from 'bun:test';
import { currentMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { isRemoteCaller } from '../src/core/remote-caller.ts';
import { storedSlugApplies, storedSlugClaimHolds } from '../src/core/rust-engine/served/stored-slug-claim.ts';

/** Live rows by source: 'Notes/Cap' lives in default only. */
const LIVE: Record<string, string[]> = { default: ['Notes/Cap'], team: [] };

function recorder() {
  const reads: Array<{ slug: string; sourceId: string; claim: MemberClaim | null; remote: boolean }> = [];
  const engine = {
    async readPageSnapshot(slug: string, opts: { sourceId: string }) {
      reads.push({ slug, sourceId: opts.sourceId, claim: currentMemberClaim(), remote: isRemoteCaller() });
      return LIVE[opts.sourceId]?.includes(slug) ? { page: { slug, deleted_at: null, source_id: opts.sourceId } } : null;
    },
  };
  return { engine, reads };
}

const page = { type: 'note', title: 'T', compiled_truth: 'B.', timeline: '' };
const entitled = { access: null, claim: null, remote: false };
const teamOnly: MemberClaim = { clientId: 'c', sourceId: 'team', allowedSources: ['team'] };

async function check(member: string, args: unknown[], ctx: Parameters<typeof storedSlugClaimHolds>[4] = entitled) {
  const { engine, reads } = recorder();
  const holds = await storedSlugClaimHolds(engine, member, 'Notes/Cap', args, ctx);
  return { holds, reads: reads.map(r => r.sourceId) };
}

describe('the stored-slug claim check', () => {
  test('putPage reads its source from args[2] only, never from a PageInput in args[1]', async () => {
    expect({
      plain: await check('putPage', ['Notes/Cap', page, { sourceId: 'default' }]),
      'no options': await check('putPage', ['Notes/Cap', page]),
      'hostile args[1]': await check('putPage', ['Notes/Cap', { ...page, sourceId: 'default' }, { sourceId: 'team' }]),
      'options not a plain record': await check('putPage', ['Notes/Cap', page, [{ sourceId: 'default' }]]),
      'source not a string': await check('putPage', ['Notes/Cap', page, { sourceId: 7 }]),
      'target not byte-equal': await check('putPage', ['notes/cap', page, { sourceId: 'default' }]),
    }).toEqual({
      plain: { holds: true, reads: ['default'] },
      'no options': { holds: true, reads: ['default'] },
      'hostile args[1]': { holds: false, reads: ['team'] },
      'options not a plain record': { holds: false, reads: [] },
      'source not a string': { holds: false, reads: [] },
      'target not byte-equal': { holds: false, reads: [] },
    });
  });

  test('reads and unlisted members never read a page: the claim does not apply to them', async () => {
    const opts = { sourceId: 'default' };
    expect({
      getTags: await check('getTags', ['Notes/Cap', opts]),
      getVersions: await check('getVersions', ['Notes/Cap', opts]),
      getPage: await check('getPage', ['Notes/Cap', opts]),
      updateSlug: await check('updateSlug', ['Notes/Cap', 'Notes/Other', opts]),
      createSegmentedPageShell: await check('createSegmentedPageShell', ['Notes/Cap', {}, opts]),
      'brain.putPage': await check('brain.putPage', ['Notes/Cap', page, opts]),
    }).toEqual({
      getTags: { holds: false, reads: [] },
      getVersions: { holds: false, reads: [] },
      getPage: { holds: false, reads: [] },
      updateSlug: { holds: false, reads: [] },
      createSegmentedPageShell: { holds: false, reads: [] },
      'brain.putPage': { holds: false, reads: [] },
    });
  });

  test('a member claim limits the check to its write source before any read, and the read runs under the claim and the caller\'s remote mark', async () => {
    const ctx = { access: null, claim: teamOnly, remote: true };
    expect({
      'ungranted source, page exists': await check('putPage', ['Notes/Cap', page, { sourceId: 'default' }], ctx),
      'ungranted source, no options': await check('upsertChunks', ['Notes/Cap', [], undefined], ctx),
      'granted source': await check('sealChunks', ['Notes/Cap', [], { sourceId: 'team' }], ctx),
    }).toEqual({
      'ungranted source, page exists': { holds: false, reads: [] },
      'ungranted source, no options': { holds: false, reads: [] },
      'granted source': { holds: false, reads: ['team'] },
    });
    const { engine, reads } = recorder();
    await storedSlugClaimHolds(engine, 'putPage', 'Notes/Cap', ['Notes/Cap', page, { sourceId: 'team' }], ctx);
    expect(reads.map(r => ({ claim: r.claim, remote: r.remote }))).toEqual([{ claim: teamOnly, remote: true }]);
    // A trusted local caller reads with no remote mark, so the mark comes from the caller, not from the check.
    const local = recorder();
    await storedSlugClaimHolds(local.engine, 'putPage', 'Notes/Cap', ['Notes/Cap', page, { sourceId: 'default' }], entitled);
    expect(local.reads.map(r => r.remote)).toEqual([false]);
  });

  test('a source must be named (no empty id), and the page read must come back from that source', async () => {
    const key = (sourceId: unknown) => ({ sourceId, slug: 'Notes/Cap' });
    // A reader that answers every source with the default page: a check that trusts the answer's slug alone holds.
    const elsewhere = async (sourceId: string) => {
      const reads: string[] = [];
      const engine = { async readPageSnapshot(slug: string, opts: { sourceId: string }) {
        reads.push(opts.sourceId);
        return { page: { slug, deleted_at: null, source_id: 'default' } };
      } };
      const holds = await storedSlugClaimHolds(engine, 'putPage', 'Notes/Cap', ['Notes/Cap', page, { sourceId }], entitled);
      return { holds, reads };
    };
    expect({
      'putPage, empty source': await check('putPage', ['Notes/Cap', page, { sourceId: '' }]),
      'lockPageKeys, empty source': await check('lockPageKeys', [[key('default'), key('')]]),
      'page from the asked source': await elsewhere('default'),
      'page from another source': await elsewhere('team'),
    }).toEqual({
      'putPage, empty source': { holds: false, reads: [] },
      'lockPageKeys, empty source': { holds: false, reads: [] },
      'page from the asked source': { holds: true, reads: ['default'] },
      'page from another source': { holds: false, reads: ['team'] },
    });
  });

  test('a scope already in normal form never applies: the call is the same with or without it, so it carries no scope', () => {
    const put = (slug: string) => [slug, page, { sourceId: 'default' }];
    expect({
      'normal form': storedSlugApplies('putPage', 'notes/cap', put('notes/cap')),
      'normal form, lock key': storedSlugApplies('lockPageKeys', 'notes/cap', [[{ sourceId: 'default', slug: 'notes/cap' }]]),
      capital: storedSlugApplies('putPage', 'Notes/Cap', put('Notes/Cap')),
      'lowercase decomposed': storedSlugApplies('upsertChunks', 'notes/cafe\u0301', ['notes/cafe\u0301', [], undefined]),
    }).toEqual({ 'normal form': false, 'normal form, lock key': false, capital: true, 'lowercase decomposed': true });
  });

  test('lockPageKeys holds only when every key of the claimed slug names a live page', async () => {
    const key = (sourceId: unknown, slug = 'Notes/Cap') => ({ sourceId, slug });
    expect({
      'one live key': await check('lockPageKeys', [[key('default')]]),
      'other slugs only': await check('lockPageKeys', [[key('default', 'notes/other')]]),
      'a live key and other slugs': await check('lockPageKeys', [[key('default', 'notes/other'), key('default')]]),
      'a live key then a missing one': await check('lockPageKeys', [[key('default'), key('team')]]),
      'a key with no string source': await check('lockPageKeys', [[key('default'), key(undefined)]]),
      'not an array': await check('lockPageKeys', [key('default')]),
      'a member claim for another source': await check('lockPageKeys', [[key('default')]], { access: null, claim: teamOnly, remote: true }),
    }).toEqual({
      'one live key': { holds: true, reads: ['default'] },
      'other slugs only': { holds: false, reads: [] },
      'a live key and other slugs': { holds: true, reads: ['default'] },
      'a live key then a missing one': { holds: false, reads: ['default', 'team'] },
      'a key with no string source': { holds: false, reads: [] },
      'not an array': { holds: false, reads: [] },
      'a member claim for another source': { holds: false, reads: [] },
    });
  });
});
