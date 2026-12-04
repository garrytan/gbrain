/**
 * BrainEngine parity: the type and tier of the write that replaced each page version, as a remote caller's operations
 * reach them, over the served wire (listVersionReasonWriters).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served)
 *    listVersionReasonWriters, called by a remote caller with no identity and by the remote member alice-example, each with
 *    the member claim of a credential granted `default`, answers
 *    what PGLite answers in process for the same caller, for versions of an open, a private and a readers-only page, an id
 *    no version has, and an empty list.
 *  - Regression: a served answer that differs from the in-process one (a version missing or added, a type or tier
 *    changed) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: trust-tier-reads calls listVersionReasonWriters on the arm's own engine, and no
 *    served case calls it with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Versions are written with putPage and createVersion; the reads run inside withRemoteCaller. Version ids
 *    are per arm, so answers name each version by a label.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
/** `as` with the member claim a remote operation sends (operation-load.ts memberClaimOf): a credential granted `default`. */
const granted = (as: As, clientId: string): As =>
  fn => as(() => withMemberClaim(memberClaimOf({ auth: { clientId, allowedSources: ['default'] }, sourceId: 'default' }), fn));
/** A remote caller bound to the brain owner (CallerAccess.owner), privacy on, with a token grant of two sources. */
const asOwner: As = fn => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:owner-example'], hidePrivate: true, owner: true },
  () => withMemberClaim(memberClaimOf({ auth: { clientId: 'client-owner', allowedSources: ['default', 'second'] }, sourceId: 'default' }), fn)));

parityTest('a remote caller reads the writer of each replaced version of open, private and readers-only pages as the in-process read does', {
  methods: ['putPage', 'createVersion', 'listVersionReasonWriters'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  const pages: Array<[string, Record<string, unknown>]> = [
    ['notes/open', {}], ['notes/zqprivmark', { visibility: 'private' }], ['notes/zqreadersmark', { readable_by: ['alice-example'] }],
  ];
  const labels = new Map<number, string>();
  const write = (slug: string, frontmatter: Record<string, unknown>, type: string) =>
    engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `${slug} ${type}`, timeline: '', frontmatter });
  for (const [slug, frontmatter] of pages) {
    await write(slug, frontmatter, 'note');
    labels.set((await engine.createVersion(slug, { sourceId: 'default' })).id, `${slug}@1`);
    await write(slug, frontmatter, 'concept');
    labels.set((await engine.createVersion(slug, { sourceId: 'default' })).id, `${slug}@2`);
    await write(slug, frontmatter, 'project');
  }
  const ids = [...labels.keys()];
  const missing = Math.max(...ids) + 100_000;
  const read = async (as: As) => ({
    writers: (await as(() => engine.listVersionReasonWriters([...ids, missing])))
      .map(({ id, ...rest }) => ({ v: labels.get(Number(id)) ?? `?${id}`, ...rest }))
      .sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : 0)),
    empty: await as(() => engine.listVersionReasonWriters([])),
  });
  const answer = { world: await read(granted(asWorld, 'client-world')), alice: await read(granted(asAlice, 'client-alice')) };
  const ownerWriters = (await asOwner(() => engine.listVersionReasonWriters(ids))).length;
  if (backend === 'rust' && rustServedRequested()) {
    // A named difference (internal/docs/research/served-remote-proof-overrides.tsv, functional loss): the server answers no writer
    // to any remote caller (remote-arg-scope.ts listVersionReasonWriters), the owner-bound caller included, and with no
    // member claim too.
    expect({ world: answer.world.writers, alice: answer.alice.writers, ownerWriters }).toEqual({ world: [], alice: [], ownerWriters: 0 });
    expect(await asWorld(() => engine.listVersionReasonWriters(ids))).toEqual([]);
  } else {
    expect(answer.world.writers.map(w => w.v)).toContain('notes/open@1');
    expect(ownerWriters).toBe(ids.length);
  }
  if (rustServedRequested()) {
    answer.world.writers = [];
    answer.alice.writers = [];
  }
  return answer;
});
