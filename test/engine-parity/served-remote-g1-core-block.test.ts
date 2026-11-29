/**
 * BrainEngine parity: the always-loaded core block of a remote context pack for a caller bound to one source (multi-user
 * lane L3, slice g1; coordinator ruling EMBER-L3-g0-final:0543-PST, fix 2).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite and Postgres in process; the Rust arm, embedded or served) a remote caller bound to
 *    the source `team` (no token grant) gets the same core block, byte for byte: the owner-designated `always_load` pages
 *    of `default` plus those of `team` (core-memory.ts sessionCoreSources), never a private `always_load` page of
 *    `default`, and never a page of a source the caller is not bound to.
 *  - Regression: on the served arm the brain server narrowed listCorePageRows to the claim's grant, which for a caller
 *    bound to `team` is `team` alone, so the remote pack lost the default core block (the in-process pack keeps it).
 *  - Why existing coverage misses it: served-arg-reads-entity reads context_pack for callers in the source `default`,
 *    where the grant and the core sources are the same.
 *  - Seam: none below the engine. Pages through putPage and createSource; the read is the real dispatchToolCall with a
 *    remote caller, which carries the member claim a remote operation sends (operation-load.ts memberClaimOf).
 */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { STDIO, remoteCall } from './served-remote-read-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const DEFAULT_MARK = 'coremarkdefaultrules7a21';
const PRIVATE_MARK = 'coremarkprivaterules4c88';
const TEAM_MARK = 'coremarkteamrules2e53';
const OTHER_MARK = 'coremarkotherrules9b17';

const core = (title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as never, title, compiled_truth: body, timeline: '', frontmatter: { always_load: true, ...frontmatter } });

parityTest('a remote context pack for a caller bound to one source carries the default core block and its own, never a private or another source\'s core page', {
  methods: ['putPage', 'setConfig', 'listCorePageRows', 'listPendingCoreEditNotices'], timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await engine.setConfig('memory.core.enabled', 'true');
  await createSource(engine, backend, 'team', {});
  await createSource(engine, backend, 'other', {});
  await engine.putPage('core/house-rules', core('House rules', `Answer briefly. ${DEFAULT_MARK}`));
  await engine.putPage('core/private-rules', core('Private rules', `Owner only. ${PRIVATE_MARK}`, { visibility: 'private' }));
  await engine.putPage('core/team-rules', core('Team rules', `Use the team glossary. ${TEAM_MARK}`), { sourceId: 'team' });
  await engine.putPage('core/other-rules', core('Other rules', `Not for team. ${OTHER_MARK}`), { sourceId: 'other' });
  const reply = await remoteCall(engine, 'context_pack', {}, { ...STDIO, sourceId: 'team' });
  expect(reply.error).toBe(false);
  const block = reply.body.core as { text?: string; pages?: unknown } | undefined;
  const text = block?.text ?? '';
  const view = {
    has: { default: text.includes(DEFAULT_MARK), team: text.includes(TEAM_MARK) },
    leaked: [PRIVATE_MARK, OTHER_MARK].filter(mark => reply.text.includes(mark) || JSON.stringify(reply.body).includes(mark)),
  };
  expect(view).toEqual({ has: { default: true, team: true }, leaked: [] });
  // The core block itself is the parity value: every arm returns the same bytes.
  return { core: { text, pages: block?.pages ?? null } };
});
