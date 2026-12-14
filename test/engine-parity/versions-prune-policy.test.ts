/**
 * BrainEngine parity: getVersions under `excludePrivate` and pruneInlineVersionsById, on a Rust arm that serves both.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote reader's getVersions leaves out a hidden live page's history and every private, pinned or
 *    reader-named snapshot, applies the caller's reader identity and private-readable grant, and withholds a snapshot's
 *    change reason when the next snapshot is hidden from that reader or was pruned. pruneInlineVersionsById deletes exactly
 *    the named inline versions of the live page (page id, source, slug and type fences, newest `keep` spared) and records the
 *    history gap; a negative `keep` on a page that passes the fences refuses with 2201W and deletes nothing. The Rust arm answers each the same: none of these cases may be refused.
 *  - Regression: the Rust store refused every excludePrivate history read, so a served Rust brain showed a remote reader
 *    snapshots (and reasons) the PGLite and Postgres engines hid.
 *  - Why existing coverage misses it: versions-raw.test.ts seeds reasons through createVersion({ reason }) and observes
 *    the prune gap through pickValidTimeEdition, which the Rust arm refuses, so those cases end on a typed refusal there.
 *    Here the reasons are stamped with readLatestVersionId + stampVersionChangeReason and the gap is read as a withheld
 *    reason.
 *  - Seam: none (typed methods only). Version ids are sequence-generated, so observables map them to body text.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';

const { parityTest } = parityArms(testBackends());

/** A snapshot of the page as it stands now, with `reason` stamped on it the way a change reason is (after a mark). */
async function snapshot(engine: BrainEngine, slug: string, reason: string | null): Promise<number> {
  const pageId = Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
  const mark = (await engine.readLatestVersionId(pageId)) ?? 0;
  const v = await engine.createVersion(slug, { sourceId: 'default' });
  if (reason !== null) expect(await engine.stampVersionChangeReason({ pageId, afterVersionId: mark, reason })).toBe(1);
  return Number(v.id);
}

describe('engine parity: versions under excludePrivate', () => {
  /** A page whose snapshots differ in privacy: private, named readers, world, pinned question, then a world live page. */
  async function privateHistory(engine: BrainEngine): Promise<void> {
    const edits: Array<[string, Record<string, unknown>]> = [
      ['Private draft', { visibility: 'private' }],
      ['Team draft', { readable_by: ['alice-example', 'group:team-a'] }],
      ['World draft', {}],
      ['Pinned draft', { pinned_question: true }],
      ['Aliased draft', { access: 'restricted' }],
    ];
    for (const [title, frontmatter] of edits) {
      await engine.putPage('notes/hist', { type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter });
      await engine.createVersion('notes/hist');
    }
    await engine.putPage('notes/hist', { type: 'note', title: 'Live', compiled_truth: 'Live.', timeline: '' });
    await engine.putPage('notes/private-live', { type: 'note', title: 'Shown once', compiled_truth: 'One.', timeline: '' });
    await engine.createVersion('notes/private-live');
    await engine.putPage('notes/private-live', { type: 'note', title: 'Now private', compiled_truth: 'Two.', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.putPage('notes/team-live', { type: 'note', title: 'Team v1', compiled_truth: 'One.', timeline: '' });
    await engine.createVersion('notes/team-live');
    await engine.putPage('notes/team-live', { type: 'note', title: 'Team now', compiled_truth: 'Two.', timeline: '', frontmatter: { readable_by: 'alice-example' } });
  }

  parityTest(
    'getVersions under excludePrivate hides a hidden live page and every private, pinned or reader-named snapshot',
    { methods: ['putPage', 'createVersion', 'getVersions'] },
    async (engine) => {
      await privateHistory(engine);
      const titles = async (slug: string, opts: { excludePrivate?: boolean; limit?: number; includeBody?: boolean } = {}) =>
        (await engine.getVersions(slug, opts)).map((v) => v.title);
      const open = await titles('notes/hist');
      const hidden = await titles('notes/hist', { excludePrivate: true });
      const limited = await titles('notes/hist', { excludePrivate: true, limit: 1 });
      const meta = await titles('notes/hist', { excludePrivate: true, includeBody: false });
      const privateLive = await titles('notes/private-live', { excludePrivate: true });
      const teamLive = await titles('notes/team-live', { excludePrivate: true });
      expect(open).toEqual(expect.arrayContaining(['Private draft', 'Team draft', 'World draft', 'Pinned draft', 'Aliased draft']));
      expect(hidden).toContain('World draft');
      expect(hidden).not.toContain('Private draft');
      expect(hidden).not.toContain('Team draft');
      expect(hidden).not.toContain('Pinned draft');
      expect(hidden).not.toContain('Aliased draft');
      expect(limited).toEqual([hidden[0]]);
      expect(meta).toEqual(hidden);
      expect(privateLive).toEqual([]);
      expect(teamLive).toEqual([]);
      const reasons = (await engine.getVersions('notes/hist', { excludePrivate: true })).map((v) => v.replaced_because ?? null);
      return { open, hidden, limited, meta, privateLive, teamLive, reasons };
    },
  );

  parityTest(
    'getVersions under excludePrivate applies a caller\'s reader identity and private-readable grant',
    { methods: ['putPage', 'createVersion', 'getVersions'] },
    async (engine) => {
      await privateHistory(engine);
      const read = (access: Parameters<typeof withCallerAccess>[0], slug = 'notes/hist') => withCallerAccess(access, async () =>
        (await engine.getVersions(slug, { excludePrivate: true })).map((v) => v.title));
      const member = await read({ identity: ['member:alice-example', 'group:team-a'], hidePrivate: true });
      const granted = await read({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true });
      const stranger = await read({ identity: ['member:bob-example'], hidePrivate: true });
      const memberTeam = await read({ identity: ['member:alice-example'], hidePrivate: true }, 'notes/team-live');
      const strangerTeam = await read({ identity: ['member:bob-example'], hidePrivate: true }, 'notes/team-live');
      expect(member).toContain('Team draft');
      expect(member).not.toContain('Private draft');
      expect(granted).toContain('Private draft');
      expect(granted).not.toContain('Pinned draft');
      expect(stranger).not.toContain('Team draft');
      expect(memberTeam).toContain('Team v1');
      expect(strangerTeam).toEqual([]);
      return { member, granted, stranger, memberTeam, strangerTeam };
    },
  );

  parityTest(
    'getVersions under excludePrivate withholds a reason whose successor is hidden from the caller',
    { methods: ['putPage', 'getPage', 'createVersion', 'readLatestVersionId', 'stampVersionChangeReason', 'getVersions'] },
    async (engine) => {
      const slug = 'notes/why';
      const steps: Array<[string, Record<string, unknown>, string]> = [
        ['One.', { visibility: 'world' }, 'r1'],
        ['Two.', { visibility: 'world' }, 'r2'],
        ['Three.', { visibility: 'private' }, 'r3'],
        ['Four.', { readable_by: ['bob-example'] }, 'r4'],
      ];
      for (const [body, frontmatter, reason] of steps) {
        await engine.putPage(slug, { type: 'note', title: 'Why', compiled_truth: body, timeline: '', frontmatter });
        await snapshot(engine, slug, reason);
      }
      await engine.putPage(slug, { type: 'note', title: 'Why', compiled_truth: 'Live.', timeline: '', frontmatter: { visibility: 'world' } });
      const reasons = async (access?: Parameters<typeof withCallerAccess>[0]) => {
        const run = async () => (await engine.getVersions(slug, access ? { excludePrivate: true } : {})).map((v) => `${v.compiled_truth}:${v.replaced_because ?? null}`);
        return access ? withCallerAccess(access, run) : run();
      };
      const trusted = await reasons();
      const alice = await reasons({ identity: ['member:alice-example'], hidePrivate: true });
      const bob = await reasons({ identity: ['member:bob-example'], hidePrivate: true });
      const aliceGranted = await reasons({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true });
      expect(trusted).toEqual(['Four.:r4', 'Three.:r3', 'Two.:r2', 'One.:r1']);
      expect(alice).toEqual(['Two.:null', 'One.:r1']);
      expect(bob).toEqual(['Four.:r4', 'Two.:null', 'One.:r1']);
      expect(aliceGranted).toEqual(['Three.:null', 'Two.:null', 'One.:r1']);
      return { trusted, alice, bob, aliceGranted };
    },
  );
});

describe('engine parity: pruneInlineVersionsById', () => {
  parityTest(
    'pruneInlineVersionsById deletes exactly the named inline versions of the live page, honors the type fence and keep, and withholds the reason before the gap',
    { methods: ['putPage', 'getPage', 'createVersion', 'readLatestVersionId', 'stampVersionChangeReason', 'getVersions', 'pruneInlineVersionsById', 'softDeletePage'] },
    async (engine) => {
      const slug = 'notes/history';
      const ids: number[] = [];
      for (let i = 1; i <= 8; i++) {
        await engine.putPage(slug, { type: 'note', title: 'History', compiled_truth: `v${i}`, timeline: '' });
        ids.push(await snapshot(engine, slug, `reason ${i}`));
      }
      const pageId = Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
      const page = { pageId, sourceId: 'default', slug };
      const kept = async () => (await engine.getVersions(slug, { sourceId: 'default' })).map((v) => v.compiled_truth);
      const remote = async () => withCallerAccess({ identity: [], hidePrivate: true }, async () =>
        (await engine.getVersions(slug, { sourceId: 'default', excludePrivate: true })).map((v) => `${v.compiled_truth}:${v.replaced_because ?? null}`));
      const trustedBefore = await engine.getVersions(slug, { sourceId: 'default' });
      const remoteBefore = await remote();
      const refused = [
        await engine.pruneInlineVersionsById(page, []),
        await engine.pruneInlineVersionsById({ ...page, slug: 'notes/moved' }, [ids[0]!]),
        await engine.pruneInlineVersionsById({ ...page, sourceId: 'other' }, [ids[0]!]),
        await engine.pruneInlineVersionsById({ ...page, type: 'person' }, [ids[0]!]),
        await engine.pruneInlineVersionsById({ ...page, pageId: 987_654 }, [ids[0]!]),
      ];
      const afterRefused = await kept();
      const remoteRefused = await remote();
      const sparedNewest = await engine.pruneInlineVersionsById({ ...page, keep: 7 }, [ids[0]!, ids[7]!, 424_242]);
      const afterKeep = await kept();
      const named = await engine.pruneInlineVersionsById({ ...page, type: 'note' }, [ids[2]!, ids[3]!, ids[3]!]);
      const afterNamed = await kept();
      const remoteNamed = await remote();
      const trustedNamed = (await engine.getVersions(slug, { sourceId: 'default' })).map((v) => `${v.compiled_truth}:${v.replaced_because ?? null}`);
      const again = await engine.pruneInlineVersionsById({ ...page, type: 'note' }, [ids[2]!, ids[3]!]);
      await engine.softDeletePage(slug, { sourceId: 'default' });
      const deleted = await engine.pruneInlineVersionsById(page, [ids[1]!]);
      const result = { trustedBefore: trustedBefore.length, remoteBefore, refused, afterRefused, remoteRefused, sparedNewest, afterKeep, named, afterNamed, remoteNamed, trustedNamed, again, deleted };
      expect(result).toEqual({
        trustedBefore: 8,
        remoteBefore: ['v8:reason 8', 'v7:reason 7', 'v6:reason 6', 'v5:reason 5', 'v4:reason 4', 'v3:reason 3', 'v2:reason 2', 'v1:reason 1'],
        refused: [0, 0, 0, 0, 0],
        afterRefused: ['v8', 'v7', 'v6', 'v5', 'v4', 'v3', 'v2', 'v1'],
        remoteRefused: ['v8:reason 8', 'v7:reason 7', 'v6:reason 6', 'v5:reason 5', 'v4:reason 4', 'v3:reason 3', 'v2:reason 2', 'v1:reason 1'],
        sparedNewest: 1,
        afterKeep: ['v8', 'v7', 'v6', 'v5', 'v4', 'v3', 'v2'],
        named: 2,
        afterNamed: ['v8', 'v7', 'v6', 'v5', 'v2'],
        // v2's successor v3 is gone, so its reason is withheld from a remote reader and kept for the trusted one.
        remoteNamed: ['v8:reason 8', 'v7:reason 7', 'v6:reason 6', 'v5:reason 5', 'v2:null'],
        trustedNamed: ['v8:reason 8', 'v7:reason 7', 'v6:reason 6', 'v5:reason 5', 'v2:reason 2'],
        again: 0,
        deleted: 0,
      });
      return result;
    },
  );

  // A negative keep is `LIMIT -1` in the spared-versions subquery: SQL raises 2201W once a live page passes the fences,
  // before any row is deleted. The Rust store clamped it to 0 and deleted the named versions. (A matching page whose
  // named ids are not its versions is left out: Postgres plans the LIMIT first and raises, PGLite answers 0.)
  parityTest(
    'pruneInlineVersionsById refuses a negative keep with 2201W and deletes nothing',
    { methods: ['putPage', 'getPage', 'createVersion', 'getVersions', 'pruneInlineVersionsById', 'softDeletePage'] },
    async (engine) => {
      const slug = 'notes/keep';
      const ids: number[] = [];
      for (let i = 1; i <= 3; i++) {
        await engine.putPage(slug, { type: 'note', title: 'Keep', compiled_truth: `v${i}`, timeline: '' });
        ids.push(Number((await engine.createVersion(slug, { sourceId: 'default' })).id));
      }
      await engine.putPage('notes/policy', { type: 'agent_policy', title: 'Policy', compiled_truth: 'rules', timeline: '' });
      const policyVersion = Number((await engine.createVersion('notes/policy', { sourceId: 'default' })).id);
      const policyId = Number((await engine.getPage('notes/policy', { sourceId: 'default' }))!.id);
      const pageId = Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
      const page = { pageId, sourceId: 'default', slug, keep: -1 };
      const outcome = async (run: () => Promise<number>) => {
        try { return `ok:${await run()}`; } catch (e) { return `err:${(e as { code?: unknown }).code}`; }
      };
      const kept = async () => (await engine.getVersions(slug, { sourceId: 'default' })).map((v) => v.compiled_truth);
      const refused = [
        await outcome(() => engine.pruneInlineVersionsById(page, [ids[0]!])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, keep: -2 }, [ids[0]!, ids[1]!])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, type: 'note' }, [ids[2]!])),
      ];
      const afterRefused = await kept();
      const fenced = [
        await outcome(() => engine.pruneInlineVersionsById(page, [])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, slug: 'notes/moved' }, [ids[0]!])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, sourceId: 'other' }, [ids[0]!])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, type: 'person' }, [ids[0]!])),
        await outcome(() => engine.pruneInlineVersionsById({ ...page, pageId: 987_654 }, [ids[0]!])),
        await outcome(() => engine.pruneInlineVersionsById({ pageId: policyId, sourceId: 'default', slug: 'notes/policy', keep: -1 }, [policyVersion])),
      ];
      const zero = await outcome(() => engine.pruneInlineVersionsById({ ...page, keep: 0 }, [ids[0]!]));
      const afterZero = await kept();
      await engine.softDeletePage(slug, { sourceId: 'default' });
      const deleted = await outcome(() => engine.pruneInlineVersionsById(page, [ids[1]!]));
      const result = { refused, afterRefused, fenced, zero, afterZero, deleted };
      expect(result).toEqual({
        refused: ['err:2201W', 'err:2201W', 'err:2201W'],
        afterRefused: ['v3', 'v2', 'v1'],
        fenced: ['ok:0', 'ok:0', 'ok:0', 'ok:0', 'ok:0', 'ok:0'],
        zero: 'ok:1',
        afterZero: ['v3', 'v2'],
        deleted: 'ok:0',
      });
      return result;
    },
  );
});

// The versions members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every excludePrivate and prune case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/versions-prune-policy.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
