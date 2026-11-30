/**
 * BrainEngine parity: the source reads a remote caller's operations reach, over the served wire: a source's detail row
 * (getSource), its strictness (getSourceStrictness), the registered local paths (listSourceLocalPaths), the admission row
 * (readAdmissionSource), the owner-only config (readOwnerOnlySourceConfig), the empty-unscoped-read check
 * (readSourcesNotReadable) and the shared skill pack table and roots (sharedSkillPackTablePresent, listSharedSkillPackRoots).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller. readSourcesNotReadable applies the remote read floor of the caller in context, so its answer differs by
 *    caller; the other reads do not depend on the caller.
 *  - Regression: a served answer that differs from the in-process one (a source missing, a floor applied for the wrong
 *    caller, or a refusal) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: write-misc, cycle-locks, import-path, source-resolver-reads, surfaced-reads and
 *    skill-pack-roots call these members on the arm's own engine, and no served case calls them with a remote caller
 *    (docs/research/served-remote-proof-inventory.tsv). The skill pack roots are read on a brain with no pack: the pack
 *    seed writes the Rust store directly, which a served client cannot reach.
 *  - Seam: none. Sources are written with the harness's createSource and pages with putPage; the reads run inside
 *    withRemoteCaller as the production callers call them.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hostIdFor } from '../../src/core/persistence/identity.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { HIDDEN, seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

parityTest('a remote caller reads source details, strictness, local paths, admission and owner-only config as the in-process read does', {
  methods: ['getSource', 'getSourceStrictness', 'listSourceLocalPaths', 'readAdmissionSource', 'readOwnerOnlySourceConfig'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'alpha', { kind: 'notes', role: 7, canonical: 'git' }, '/srv/brain/alpha');
  await createSource(engine, backend, 'loose', { canonical: 'database' }, '/srv/brain/loose');
  await createSource(engine, backend, 'phone', { kind: 'imessage' }, '');
  await createSource(engine, backend, 'flag', { owner_only: true });
  const ids = ['alpha', 'loose', 'phone', 'flag', 'default', 'no-such-source'];
  const read = async () => {
    const out: Record<string, unknown> = {};
    for (const id of ids) {
      const detail = await engine.getSource(id);
      if (detail) expect(detail.created_at).toBeTruthy();
      const admission = await engine.readAdmissionSource(id);
      if (admission) expect(admission.incarnation).toMatch(UUID);
      out[id] = {
        detail: detail && { ...detail, created_at: 'set', last_sync_at: detail.last_sync_at ? 'set' : null },
        strict: await engine.getSourceStrictness(id),
        admission: admission && { ...admission, incarnation: 'uuid' },
        ownerOnly: await engine.readOwnerOnlySourceConfig(id),
      };
    }
    return { sources: out, paths: [...await engine.listSourceLocalPaths()].sort() };
  };
  const answer = { world: await asWorld(read), alice: await asAlice(read) };
  expect(answer.world.paths).toEqual(['/srv/brain/alpha', '/srv/brain/loose']);
  expect((answer.world.sources.alpha as { strict: boolean }).strict).toBe(true);
  expect((answer.world.sources['no-such-source'] as { detail: unknown }).detail).toBeNull();
  return answer;
});

parityTest('a remote caller asks whether its sources hold nothing it can read, under its own read floor, as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'readSourcesNotReadable'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'empty');
  await createSource(engine, backend, 'readers');
  await engine.putPage('notes/readers-only', { type: 'note', title: 'Readers only', compiled_truth: 'Only alice-example reads this. zqreadersmark.',
    timeline: '', frontmatter: { readable_by: ['alice-example'] } }, { sourceId: 'readers' });
  const read = async () => {
    const out: Record<string, boolean> = {};
    for (const readable of [['empty'], ['default'], ['readers'], ['empty', 'readers'], []]) {
      for (const facts of [false, true]) {
        for (const excludePrivate of [false, true]) {
          out[`${readable.join('+') || 'none'}:${facts ? 'facts' : 'pages'}:${excludePrivate ? 'floor' : 'all'}`] =
            await engine.readSourcesNotReadable(readable, { facts, excludePrivate });
        }
      }
    }
    return out;
  };
  const answer = { world: await asWorld(read), alice: await asAlice(read) };
  expect(answer.world['empty:pages:floor']).toBe(true);
  expect(answer.world['default:pages:floor']).toBe(false);
  // Under the floor a readers-only source holds nothing a caller with no identity can read.
  expect([answer.world['readers:pages:floor'], answer.world['readers:pages:all']]).toEqual([true, false]);
  expect(JSON.stringify(answer)).not.toMatch(new RegExp(HIDDEN.join('|')));
  return answer;
});

parityTest('a remote caller reads whether the shared skill pack table exists and the pack roots of a brain with no pack, as the in-process read does', {
  methods: ['sharedSkillPackTablePresent', 'listSharedSkillPackRoots'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'skills', {}, '/srv/brain/skills');
  const host = hostIdFor(engine);
  const read = async () => ({
    present: await engine.sharedSkillPackTablePresent(),
    roots: await engine.listSharedSkillPackRoots(host),
    otherHost: await engine.listSharedSkillPackRoots('00000000-0000-4000-8000-000000000001'),
  });
  const answer = { world: await asWorld(read), alice: await asAlice(read) };
  expect(answer.world).toEqual({ present: true, roots: [], otherHost: [] });
  return answer;
});
