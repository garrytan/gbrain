/**
 * BrainEngine parity: the always-loaded core block of a remote context pack for a caller bound to one source (multi-user
 * lane L3, slice g1; coordinator ruling EMBER-L3-g0-final:0543-PST, fix 2).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite and Postgres in process; the Rust arm, embedded or served) a remote caller bound to
 *    the source `team` (no token grant) gets the same core block, byte for byte: the owner-designated `always_load` pages
 *    of `default` plus those of `team` (core-memory.ts sessionCoreSources), never a private `always_load` page of
 *    `default`, and never a page of a source the caller is not bound to.
 *    A caller whose token grant names only `team` gets the `team` core block alone, in process and remote alike.
 *  - Regression: on the served arm the brain server narrowed listCorePageRows to the claim's grant, which for a caller
 *    bound to `team` is `team` alone, so the remote pack lost the default core block (the in-process pack keeps it).
 *  - Why existing coverage misses it: served-arg-reads-entity reads context_pack for callers in the source `default`,
 *    where the grant and the core sources are the same.
 *  - Seam: none below the engine. Pages through putPage and createSource; the read is the real dispatchToolCall with a
 *    remote caller, which carries the member claim a remote operation sends (operation-load.ts memberClaimOf).
 */
import { expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { STDIO, remoteCall } from './served-remote-read-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const DEFAULT_MARK = 'coremarkdefaultrules7a21';
const PRIVATE_MARK = 'coremarkprivaterules4c88';
const TEAM_MARK = 'coremarkteamrules2e53';
const OTHER_MARK = 'coremarkotherrules9b17';
const REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const core = (title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as never, title, compiled_truth: body, timeline: '', frontmatter: { always_load: true, ...frontmatter } });

async function seedCore(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await engine.setConfig('memory.core.enabled', 'true');
  await createSource(engine, backend, 'team', {});
  await createSource(engine, backend, 'other', {});
  await engine.putPage('core/house-rules', core('House rules', `Answer briefly. ${DEFAULT_MARK}`));
  await engine.putPage('core/private-rules', core('Private rules', `Owner only. ${PRIVATE_MARK}`, { visibility: 'private' }));
  await engine.putPage('core/team-rules', core('Team rules', `Use the team glossary. ${TEAM_MARK}`), { sourceId: 'team' });
  await engine.putPage('core/other-rules', core('Other rules', `Not for team. ${OTHER_MARK}`), { sourceId: 'other' });
}

/** The caller's core block, which marks it carries, and which marks it must never carry. */
async function readCore(engine: BrainEngine, ctx: Record<string, unknown>) {
  const reply = await remoteCall(engine, 'context_pack', {}, ctx);
  expect(reply.error).toBe(false);
  const block = reply.body.core as { text?: string; pages?: unknown } | undefined;
  const text = block?.text ?? '';
  const view = {
    has: { default: text.includes(DEFAULT_MARK), team: text.includes(TEAM_MARK) },
    leaked: [PRIVATE_MARK, OTHER_MARK].filter(mark => reply.text.includes(mark) || JSON.stringify(reply.body).includes(mark)),
  };
  // The core block itself is the parity value: every arm returns the same bytes, except each page's revision, a random
  // uuid each engine mints on write (pages.knowledge_revision, read by core-memory.ts listCorePages since master #11170).
  // Every page must carry one; its use in finding stale compiled core views is checked in
  // test/compiled-summary-withdrawal-invalidation.serial.test.ts.
  const pages = (block?.pages as Array<Record<string, unknown>> | undefined)?.map((p) => {
    expect(String(p.revision)).toMatch(REVISION);
    return { ...p, revision: '<revision>' };
  }) ?? null;
  return { view, core: { text, pages } };
}

parityTest('a remote context pack for a caller bound to one source carries the default core block and its own, never a private or another source\'s core page', {
  methods: ['putPage', 'setConfig', 'listCorePageRows', 'listPendingCoreEditNotices'], timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedCore(engine, backend);
  const { view, core: block } = await readCore(engine, { ...STDIO, sourceId: 'team' });
  expect(view).toEqual({ has: { default: true, team: true }, leaked: [] });
  return { core: block };
});

// A token grant that names only `team` keeps the default core block out, in process and remote alike
// (sessionCoreSources filters the core sources by the grant).
parityTest('a remote context pack for a caller whose token grant names only one source carries that source\'s core block alone', {
  methods: ['putPage', 'setConfig', 'listCorePageRows', 'listPendingCoreEditNotices'], timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedCore(engine, backend);
  const granted = { ...STDIO, transport: 'http', sourceId: 'team', auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: 'team', allowedSources: ['team'] } };
  const { view, core: block } = await readCore(engine, granted);
  expect(view).toEqual({ has: { default: false, team: true }, leaked: [] });
  return { core: block };
});
