/**
 * BrainEngine parity: the type and tier of the write that replaced each page version, as a remote caller's operations
 * reach them, over the served wire (listVersionReasonWriters).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served)
 *    listVersionReasonWriters, called by a remote caller with no identity and by the remote member alice-example, answers
 *    what PGLite answers in process for the same caller, for versions of an open, a private and a readers-only page, an id
 *    no version has, and an empty list.
 *  - Regression: a served answer that differs from the in-process one (a version missing or added, a type or tier
 *    changed) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: trust-tier-reads calls listVersionReasonWriters on the arm's own engine, and no
 *    served case calls it with a remote caller (docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Versions are written with putPage and createVersion; the reads run inside withRemoteCaller. Version ids
 *    are per arm, so answers name each version by a label.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

parityTest('a remote caller reads the writer of each replaced version of open, private and readers-only pages as the in-process read does', {
  methods: ['putPage', 'createVersion', 'listVersionReasonWriters'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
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
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.writers.map(w => w.v)).toContain('notes/open@1');
  return answer;
});
