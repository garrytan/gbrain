/**
 * BrainEngine parity — the page reads a remote caller's record and a purge-marked page drive through `excludePrivate`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate`, `readPageSnapshot` on a page that holds withdrawn or purged claims overlays
 *    them exactly as the SQL engines do (a fact withdrawal strikes the claim, a `*` global purge erases it and is
 *    resolved into the snapshot's markers), and a page read under a remote caller's record is judged by the record
 *    the request captured, never by the folder rules or pending prefixes that changed after it.
 *  - Regression: an engine that returns a purged claim verbatim leaks a fact the operator erased, and an engine that
 *    judges a caller by the live rulebook instead of the captured record shows or hides pages the SQL engines would
 *    not (a pending prefix applied after the record was captured must not hide the page; one the record named must).
 *  - Why existing coverage misses it: the overlay cases need a fact purge written through the typed members, and the
 *    record cases need a caller record captured through `remoteCallerAccess` on a brain whose rules change afterwards.
 *  - Seam: none in the cases. Typed methods only (no executeRaw: D18); on the Rust arm the store decides, and where it
 *    cannot reproduce the SQL (a page with withdrawals or purges under a caller policy) it refuses the typed refusal
 *    `withdrawal_overlay`, exactly as `getPage` does.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { hasPendingMigrations } from '../../src/core/migrate.ts';
import { loadRustArmAddon } from './rust-arm.ts';
import { chunk } from './chunk-fixtures.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());
import { rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { storeNativeCached } from '../../src/core/rust-engine/store-members/private-provenance.ts';

/** A page whose compiled truth holds the claim in a facts fence, the only body the withdrawal overlay rewrites. */
const page = (title: string) =>
  ({ type: 'note' as const, title, compiled_truth: ['## Facts', '<!--- gbrain:facts:begin -->',
    '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
    `| 1 | Purged secret claim about ${title} | fact | 1.0 | world | medium | 2017-01-01 |  | chat |  |`,
    '<!--- gbrain:facts:end -->', ''].join('\n'), timeline: '', frontmatter: {} });
const CLAIM = /Purged secret claim/;

/** A caller record for `member`, captured now, the way a remote request captures it. */
async function memberRecord(engine: BrainEngine, member: string) {
  return withEngineScope(engine, () => remoteCallerAccess(engine, undefined, undefined, 'stdio', null, member, true));
}

/** Fresh Rust stores apply their access migrations after the member writes; wait for them to finish. */
async function settle(engine: BrainEngine, backend: string): Promise<void> {
  if (backend !== 'rust') return;
  for (let i = 0; i < 100 && await hasPendingMigrations(engine); i++) await new Promise(resolve => setTimeout(resolve, 50));
}

/** A wanted link, seeded the way each arm serves the write: the Rust engine does not serve the engine member yet
 * (the links capability is a later part), so the Rust arm writes the row through its native store handle directly
 * (the store's own write method, the same fixture `wanted-pages-direct.test.ts` uses) while the SQL arms use the
 * engine member. Every arm writes the same row and the wanted read itself stays a compared member call. */
async function seedWantedLink(engine: BrainEngine, backend: string, origin: { pageId: number; sourceId: string }, target: string): Promise<void> {
  const replacement = { rows: [{ producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: 'default', target_ref: target, link_type: '', context: '' }], producers: ['body' as const] };
  if (backend === 'rust') await (engine as RustEngine).openStore('listWantedPages').brain.replaceWantedLinkRows(origin, replacement);
  else await engine.replaceWantedLinkRows(origin, replacement);
}

/** A read that must serve on a restricted native store: a typed refusal inside it is the bug (the member read the
 * brain as a seeded copy), so it is caught and named, never counted as a pass. */
const mustServe = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
  try { return await run(); } catch (e) { throw new Error(`${what} refused on a reader-only native read: ${(e as Error).message}`); }
};

describe('engine parity: snapshot overlay and caller records under excludePrivate', () => {
  // The relax case joins its engine to private-visibility's process-global expose/strict sets; the reset keeps the
  // last arm's registry entry from lingering for later tests in this file (carbon #7's optional afterEach, taken).
  afterEach(async () => {
    const { __resetPrivateVisibilityCacheForTests } = await import('../../src/core/search/private-visibility.ts');
    __resetPrivateVisibilityCacheForTests();
  });
  parityTest('readPageSnapshot under excludePrivate strikes a purged claim, as the SQL overlay does', { methods: ['putPage', 'insertFacts', 'readPageSnapshot'], declines: [{ member: 'readPageSnapshot', option: 'excludePrivate on a page with withdrawals or purges: the store does not overlay them' }] }, async engine => {
    const slug = 'people/erin-example';
    await engine.putPage(slug, page('Erin'));
    await engine.insertFacts([{ fact: 'Purged secret claim about Erin', row_num: 1, source: 'test', source_markdown_slug: slug, entity_slug: slug, visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertPageFactPurges('default', slug, '00000000-0000-0000-0000-000000000001', 'test');
    const snapshot = await engine.readPageSnapshot(slug, { excludePrivate: true });
    expect(snapshot === null || CLAIM.test(snapshot.page.compiled_truth)).toBe(false);
    return { claimVisible: snapshot !== null && CLAIM.test(snapshot.page.compiled_truth), markers: (snapshot?.withdrawals ?? []).map(w => ({ visibility: w.visibility, purged: w.purged === true })) };
  });

  parityTest('readPageSnapshot under excludePrivate erases a page hit by a star global purge', { methods: ['putPage', 'insertFacts', 'readPageSnapshot'], declines: [{ member: 'readPageSnapshot', option: 'excludePrivate on a page with withdrawals or purges: the store does not overlay them' }] }, async engine => {
    const slug = 'notes/global-purge-example';
    await engine.putPage(slug, page('Global'));
    await engine.insertFacts([{ fact: 'Purged secret claim about Global', row_num: 1, source: 'test', source_markdown_slug: slug, entity_slug: null, visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertPageFactPurges('default', slug, '00000000-0000-0000-0000-000000000002', 'test');
    const snapshot = await engine.readPageSnapshot(slug, { excludePrivate: true });
    expect(snapshot === null || CLAIM.test(snapshot.page.compiled_truth)).toBe(false);
    expect(snapshot === null || (snapshot.globalPurges?.count ?? 0) === 0 || snapshot.globalPurges!.world_only === true).toBe(true);
    return { claimVisible: snapshot !== null && CLAIM.test(snapshot.page.compiled_truth), globalPurges: snapshot?.globalPurges?.count ?? null };
  });

  parityTest('a private-pages grant reads the private page of an unrestricted brain, the default single-user shape', { methods: ['putPage', 'sealChunks', 'getPage', 'listPages', 'searchKeywordPages', 'readPageSnapshot'] }, async engine => {
    // Zero members: the brain is unrestricted, the shape a fresh personal brain has. The caller carries a
    // private-pages grant on the whole default source, the way a verified remote credential does.
    await engine.putPage('notes/secret', { type: 'note', title: 'Secret', compiled_truth: 'private canary text', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.putPage('notes/open', { type: 'note', title: 'Open', compiled_truth: 'public canary text', timeline: '', frontmatter: {} });
    // An excludePrivate search asks for safe chunks: seal both pages so the search arms see them.
    await engine.sealChunks('notes/secret', [chunk(0, 'private canary text')]);
    await engine.sealChunks('notes/open', [chunk(0, 'public canary text')]);
    const caller = await withEngineScope(engine, () => remoteCallerAccess(engine, undefined, ['default'], 'http', null, undefined, true));
    expect(caller.restricted).toBe(false);
    expect(caller.privateReadableSources).toEqual(['default']);
    // A granted read never refuses: a typed refusal here is the bug (a native brain read as a shadow copy), so it
    // is caught and named, never counted as one of the refusals a parity case may end on.
    const mustServe = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
      try { return await run(); } catch (e) { throw new Error(`${what} refused on a granted unrestricted read: ${(e as Error).message}`); }
    };
    const read = await mustServe('getPage', () => withEngineScope(engine, () => withCallerAccess(caller, () => engine.getPage('notes/secret', { excludePrivate: true }))));
    const snapshot = await mustServe('readPageSnapshot', () => withEngineScope(engine, () => withCallerAccess(caller, () => engine.readPageSnapshot('notes/secret', { excludePrivate: true }))));
    const list = await mustServe('listPages', () => withEngineScope(engine, () => withCallerAccess(caller, () => engine.listPages({ excludePrivate: true }))));
    const search = await mustServe('searchKeywordPages', () => withEngineScope(engine, () => withCallerAccess(caller, () => engine.searchKeywordPages('canary', { excludePrivate: true }, { limit: 10 }))));
    expect(read?.slug).toBe('notes/secret');
    expect(snapshot?.page.slug).toBe('notes/secret');
    expect((list ?? []).map(p => p.slug)).toEqual(['notes/open', 'notes/secret']);
    expect([...search.map(r => r.slug)].sort()).toEqual(['notes/open', 'notes/secret']);
    return { read: read?.slug ?? null, snapshot: snapshot?.page.slug ?? null, list: (list ?? []).map(p => p.slug), search: [...search.map(r => r.slug)].sort() };
  });

  parityTest('a captured caller record judges by its own coverage, not by pending prefixes applied after it', { methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'getPage'] }, async (engine, backend) => {
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('partners/plan', page('Partners'));
    await settle(engine, backend);
    // The record is captured before the rule exists: no satisfied rule, no covered prefix.
    const bob = await memberRecord(engine, 'bob-example');
    await engine.ensureAccessPolicyState('default');
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r1', prefix: 'partners/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['partners/'], revision: 1, actor: 'owner' });
    // The SQL judges the record: the page is readable (it names no rule yet and the record covers nothing), whatever
    // the live pending prefix says. An engine judging the live rulebook hides it instead.
    const read = await withEngineScope(engine, () => withCallerAccess(bob, () => engine.getPage('partners/plan', { excludePrivate: true })));
    expect(read?.slug).toBe('partners/plan');
    return { slug: read?.slug ?? null };
  });

  parityTest('a caller record with a private-readable grant reads the private page of its granted source', { methods: ['insertAccessMember', 'putPage', 'getPage'] }, async engine => {
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('partners/secret-plan', { type: 'note', title: 'Secret', compiled_truth: 'a secret plan', timeline: '', frontmatter: { visibility: 'private' } });
    noteSchemaVersion(engine, LATEST_SCHEMA_VERSION);
    // The record carries the caller's private-readable grant for the source, the way a remote request's verified
    // credential does. The SQL reads the private page through it; a store that dropped the grant would hide it.
    const granted = await withEngineScope(engine, () => withCallerAccess(
      { identity: ['member:bob-example'], privateReadableSources: ['default'], hidePrivate: true, restricted: true },
      () => engine.getPage('partners/secret-plan', { excludePrivate: true })));
    expect(granted?.slug).toBe('partners/secret-plan');
    // The same caller without the grant reads nothing.
    const ungranted = await withEngineScope(engine, () => withCallerAccess(
      { identity: ['member:bob-example'], privateReadableSources: [], hidePrivate: true, restricted: true },
      () => engine.getPage('partners/secret-plan', { excludePrivate: true })));
    expect(ungranted).toBeNull();
    return { granted: granted?.slug ?? null, ungranted: ungranted?.slug ?? null };
  });

  parityTest('a caller record that names a covered prefix hides the page under it, whatever the store holds live', { methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'getPage'] }, async (engine, backend) => {
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('partners/plan', page('Partners'));
    await engine.putPage('legacy/old-plan', page('Legacy'));
    await settle(engine, backend);
    await engine.ensureAccessPolicyState('default');
    // Two prefixes go pending: one the rule stamps, one only the record keeps.
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r1', prefix: 'partners/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['partners/', 'legacy/'], revision: 1, actor: 'owner' });
    // The record is captured while both prefixes are pending, so it covers both...
    const bob = await memberRecord(engine, 'bob-example');
    // ...then the restamp finishes: the rule's pages are stamped, the legacy prefix stops being pending and no page
    // under it is stamped, so the live rulebook no longer hides the legacy page from anyone.
    await engine.finishAccessRestamp('default');
    const read = await withEngineScope(engine, () => withCallerAccess(bob, () => engine.getPage('partners/plan', { excludePrivate: true })));
    const legacy = await withEngineScope(engine, () => withCallerAccess(bob, () => engine.getPage('legacy/old-plan', { excludePrivate: true })));
    // The SQL judges the record: the covered prefixes hide both pages for this caller, the legacy one by the record's
    // coverage alone (no stamped rule, nothing pending), so a store that dropped the record's coverage shows it.
    expect(read).toBeNull();
    expect(legacy).toBeNull();
    return { ruled: read?.slug ?? null, covered: legacy?.slug ?? null };
  });

  // A reader-only caller on a restricted NATIVE store still reads through every family that serves its form: the
  // store's rulebook is its own, so nothing fails closed here. A typed refusal inside these reads is the bug (the
  // member read the brain as a seeded copy), so it is caught and named, never counted as a pass.
  parityTest('a reader-only caller on a restricted native brain reads through the title, wanted-page, snippet and fact families', { methods: ['insertAccessMember', 'putPage', 'sealChunks', 'insertFacts', 'findPagesByTitles', 'listWantedPages', 'readExactSnippetChunks', 'listFactsByEntity'] }, async (engine, backend) => {
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    // A visible page and two nameable hidden shapes: `readable_by` names a reader the caller is not, and
    // `visibility: private`. (The folder-ruled shape is its own case below.)
    await engine.putPage('notes/plan', page('Plan'));
    await engine.putPage('notes/hidden-reader', { type: 'note', title: 'Hidden Reader', compiled_truth: 'hidden reader body', timeline: '', frontmatter: { readable_by: ['member:alice-example'] } });
    await engine.putPage('notes/hidden-private', { type: 'note', title: 'Hidden Private', compiled_truth: 'hidden private body', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    // Wanted links from the visible page and every hidden page, chunks on all three, a visible fact and a hidden fact.
    await engine.sealChunks('notes/plan', [chunk(0, 'the plan of the partner retreat')]);
    await engine.sealChunks('notes/hidden-reader', [chunk(0, 'hidden reader chunk text')]);
    await engine.sealChunks('notes/hidden-private', [chunk(0, 'hidden private chunk text')]);
    await engine.insertFacts([{ fact: 'the partner retreat plan is ready', row_num: 1, source: 'test', source_markdown_slug: 'notes/plan', entity_slug: 'notes/plan', visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertFacts([{ fact: 'hidden reader secret fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden-reader', entity_slug: 'notes/hidden-reader', visibility: 'world' } as never], { source_id: 'default' });
    const planRow = await engine.readPageSnapshot('notes/plan', {});
    const readerRow = await engine.readPageSnapshot('notes/hidden-reader', {});
    const privateRow = await engine.readPageSnapshot('notes/hidden-private', {});
    for (const [row, target] of [[planRow, 'notes/missing-plan-target'], [readerRow, 'notes/missing-reader-target'], [privateRow, 'notes/missing-private-target']] as const) {
      await seedWantedLink(engine, backend, { pageId: Number((row?.page as { id: number }).id), sourceId: 'default' }, target);
    }
    const bob = await memberRecord(engine, 'bob-example');
    expect(bob.restricted).toBe(true);
    // This arm's real page id (a snippet key names a page by its database id), read through the typed snapshot member.
    const snap = await engine.readPageSnapshot('notes/plan', {});
    const planId = Number((snap?.page as { id: number } | undefined)?.id);
    const readerId = Number((readerRow?.page as { id: number }).id);
    const privateId = Number((privateRow?.page as { id: number }).id);
    const titles = await mustServe('findPagesByTitles', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.findPagesByTitles(['plan', 'hidden reader', 'hidden private'], ['default'], ['note'], { excludePrivate: true }))));
    const wanted = await mustServe('listWantedPages', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listWantedPages({ sourceId: 'default', limit: 10, offset: 0, excludePrivate: true }))));
    // The snippet keys name every page (the visible one and both nameable hidden ones): only the visible chunk returns.
    const snippets = await mustServe('readExactSnippetChunks', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.readExactSnippetChunks([
      { pageId: planId, chunkIndex: 0, snippet: 'the plan' },
      { pageId: readerId, chunkIndex: 0, snippet: 'hidden reader' },
      { pageId: privateId, chunkIndex: 0, snippet: 'hidden private' },
    ], { excludePrivate: true }))));
    const facts = await mustServe('listFactsByEntity', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listFactsByEntity('default', 'notes/plan', { excludePrivate: true } as never))));
    const hiddenFacts = await mustServe('listFactsByEntity hidden', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listFactsByEntity('default', 'notes/hidden-reader', { excludePrivate: true } as never))));
    expect(titles.map(t => t.slug)).toEqual(['notes/plan']);
    // The visible page's wanted link is the only one a caller reads (the hidden origins' links are filtered out).
    expect(wanted?.total).toBe(1);
    expect(snippets.length).toBe(1);
    expect(facts.length).toBe(1);
    expect(hiddenFacts.length).toBe(0);
    // Normalized cross-arm observables: every family's answer, the hidden shapes excluded, the visible page present.
    return {
      titles: titles.map(t => t.slug),
      wanted: wanted?.total ?? null,
      snippets: snippets.map(s => String((s as unknown as Record<string, unknown>).chunk_text ?? '')),
      facts: facts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
      hiddenFacts: hiddenFacts.length,
    };
  });

  // The folder-ruled shape as its own case: the rule is applied and restamped on every arm, and the ruled page
  // carries a chunk, a snippet key, a wanted link and a fact, so each family's filter is the only thing that can
  // keep the ruled page out of a reader-only caller's answer.
  parityTest('a folder-ruled page the restamp stamps hides from a reader-only caller in every family', { methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'sealChunks', 'insertFacts', 'findPagesByTitles', 'listWantedPages', 'readExactSnippetChunks', 'listFactsByEntity'] }, async (engine, backend) => {
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('notes/plan', page('Plan'));
    await engine.putPage('notes/hidden-ruled', page('Hidden Ruled'));
    await engine.ensureAccessPolicyState('default');
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-reader', prefix: 'notes/hidden-ruled', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/hidden-ruled'], revision: 1, actor: 'owner' });
    await engine.finishAccessRestamp('default');
    // The ruled page carries a chunk, a wanted link and a fact; the visible page carries the same, as the control.
    await engine.sealChunks('notes/plan', [chunk(0, 'the plan of the partner retreat')]);
    await engine.sealChunks('notes/hidden-ruled', [chunk(0, 'the ruled page holds a secret')]);
    await engine.insertFacts([{ fact: 'the partner retreat plan is ready', row_num: 1, source: 'test', source_markdown_slug: 'notes/plan', entity_slug: 'notes/plan', visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertFacts([{ fact: 'the ruled page holds a secret fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden-ruled', entity_slug: 'notes/hidden-ruled', visibility: 'world' } as never], { source_id: 'default' });
    const ruledRow = await engine.readPageSnapshot('notes/hidden-ruled', {});
    const planRow = await engine.readPageSnapshot('notes/plan', {});
    const planId = Number((planRow?.page as { id: number }).id);
    const ruledId = Number((ruledRow?.page as { id: number }).id);
    await seedWantedLink(engine, backend, { pageId: planId, sourceId: 'default' }, 'notes/missing-plan-target');
    await seedWantedLink(engine, backend, { pageId: ruledId, sourceId: 'default' }, 'notes/missing-ruled-target');
    const bob = await memberRecord(engine, 'bob-example');
    expect(bob.restricted).toBe(true);
    const titles = await mustServe('findPagesByTitles', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.findPagesByTitles(['plan', 'hidden ruled'], ['default'], ['note'], { excludePrivate: true }))));
    const wanted = await mustServe('listWantedPages', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listWantedPages({ sourceId: 'default', limit: 10, offset: 0, excludePrivate: true }))));
    const snippets = await mustServe('readExactSnippetChunks', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.readExactSnippetChunks([{ pageId: planId, chunkIndex: 0, snippet: 'the plan' }, { pageId: ruledId, chunkIndex: 0, snippet: 'the ruled page' }], { excludePrivate: true }))));
    const planFacts = await mustServe('listFactsByEntity', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listFactsByEntity('default', 'notes/plan', { excludePrivate: true } as never))));
    const ruledFacts = await mustServe('listFactsByEntity', () => withEngineScope(engine, () => withCallerAccess(bob, () => engine.listFactsByEntity('default', 'notes/hidden-ruled', { excludePrivate: true } as never))));
    // The visible page is the only thing a reader-only caller reads: its wanted link, its chunk, its fact; the ruled
    // page is absent from every family, so a filter that hides everything cannot pass.
    expect(titles.map(t => t.slug)).toEqual(['notes/plan']);
    expect(wanted?.total).toBe(1);
    expect(snippets.length).toBe(1);
    expect(planFacts.length).toBe(1);
    expect(ruledFacts.length).toBe(0);
    // Normalized cross-arm observables: the visible page present, the ruled page absent from every family.
    return {
      titles: titles.map(t => t.slug),
      wanted: wanted?.total ?? null,
      snippets: snippets.map(s => String((s as unknown as Record<string, unknown>).chunk_text ?? '')),
      planFacts: planFacts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
      ruledFacts: ruledFacts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
    };
  });

  // A failed seed-id read fails closed for that call only: the next call on the same handle re-reads it, so a
  // transient failure never pins the store as a copy until reconnect.
  test('a seed-id read that fails once is retried on the next call, never pinned on the handle', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return;
    await resetArm(arm);
    // Self-contained: the pg arm resets and seeds its own member, so the record is restricted however the file runs.
    await resetArm(pgArm);
    await pgArm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    const record = await memberRecord(pgArm.engine, 'bob-example');
    await arm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await arm.engine.putPage('notes/plan', page('Plan'));
    const brain = (arm.engine as unknown as { openStore(member: string): { brain: Record<string, unknown> } }).openStore('findPagesByTitles').brain;
    const real = (brain.storedSeedId as (...a: unknown[]) => Promise<string | null>).bind(brain);
    let failOnce = true;
    brain.storedSeedId = async () => {
      if (failOnce) { failOnce = false; throw new Error('transient seed-id failure'); }
      return await real();
    };
    const refuse = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const first = await refuse(() => withEngineScope(arm.engine, () => withCallerAccess(record, () => arm.engine.findPagesByTitles(['plan'], ['default'], ['note'], { excludePrivate: true }))));
    expect(first).toBe('engine_capability_missing:folder_rules_unseeded');
    const second = await refuse(() => withEngineScope(arm.engine, () => withCallerAccess(record, () => arm.engine.findPagesByTitles(['plan'], ['default'], ['note'], { excludePrivate: true }))));
    expect(second).toBe('served');
    expect(await real()).toBe(null);
  }, 60_000);

  // A seeded copy decides for itself: the SQL primary's caller record (which says its own store is native) replayed
  // onto a seeded Rust copy must refuse the reader-only families, never serve the rows the primary hides. Today the
  // record's flag crosses over and the copy serves: this case goes red until the store decides.
  test('a seeded Rust copy refuses the SQL primary reader record, through every reader-only family', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return; // the Rust arm is off: this case reads the store directly
    // A reader record captured on the SQL engine (the way a remote request captures it on the primary),
    // self-contained: the pg arm resets and seeds its own member first.
    await resetArm(pgArm);
    const grant = await withEngineScope(pgArm.engine, () => remoteCallerAccess(pgArm.engine, undefined, ['default'], 'http', null, undefined, true));
    expect(grant.restricted).toBe(false);
    await pgArm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    const record = await memberRecord(pgArm.engine, 'bob-example');
    expect(record.restricted).toBe(true);
    // A fresh Rust store that a seed claimed: its own storedSeedId answers with the seed, the shape a copy has.
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-copy-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>; storedSeedId(): Promise<string | null> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-red', 'native-v1');
    await seededStore.importRelation('seed-red', 'pages', []);
    expect(await seededStore.storedSeedId()).toBe('seed-red');
    await seeded.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await seeded.putPage('notes/plan', page('Plan'));
    const refuse = async (what: string, run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return `${what} served`; } catch (e) { return `${what}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const outcomes = [
      await refuse('findPagesByTitles', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.findPagesByTitles(['plan'], ['default'], ['note'], { excludePrivate: true })))),
      await refuse('listWantedPages', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.listWantedPages({ sourceId: 'default', limit: 10, offset: 0, excludePrivate: true })))),
      await refuse('readExactSnippetChunks', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.readExactSnippetChunks([{ pageId: 1, chunkIndex: 0, snippet: 'the plan' }], { excludePrivate: true })))),
      await refuse('listFactsByEntity', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.listFactsByEntity('default', 'notes/plan', { excludePrivate: true } as never)))),
      // The page-row members a seeded copy must refuse under a caller record too (PAGE_ROWS_CALLER): the copy's
      // empty rulebook would otherwise judge the record's snapshot, or leak the granted private pages.
      await refuse('readPageSnapshot', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.readPageSnapshot('notes/plan', { excludePrivate: true })))),
      await refuse('searchKeywordPages', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.searchKeywordPages('plan', { excludePrivate: true }, { limit: 10 })))),
    ];
    for (const outcome of outcomes) expect(outcome).toContain('engine_capability_missing:folder_rules_unseeded');
    // An unrestricted caller with a private-readable grant: the page-row reads refuse private_grant on a seeded
    // copy (the shadow would read its private pages as a leak), across every member that can return page rows.
    const granted = [
      await refuse('getPage', () => withEngineScope(seeded, () => withCallerAccess(grant, () => seeded.getPage('notes/plan', { excludePrivate: true })))),
      await refuse('listPages', () => withEngineScope(seeded, () => withCallerAccess(grant, () => seeded.listPages({ excludePrivate: true })))),
      await refuse('readPageSnapshot', () => withEngineScope(seeded, () => withCallerAccess(grant, () => seeded.readPageSnapshot('notes/plan', { excludePrivate: true })))),
      await refuse('searchKeywordPages', () => withEngineScope(seeded, () => withCallerAccess(grant, () => seeded.searchKeywordPages('plan', { excludePrivate: true }, { limit: 10 })))),
    ];
    for (const outcome of granted) expect(outcome).toContain('engine_capability_missing:private_grant');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // A seeded copy of an unrestricted brain serves the callerless 'read' policy (the shadow child answers its page
  // reads from the copy), but the access guards refuse by name: the callerless 'access' policy and the world read
  // judge folder rules, and no fact on a copy can prove the primary's rulebook empty. The named over-refusal: a
  // copy of an UNRESTRICTED primary would answer its empty rulebook identically, but the copy cannot know that.
  test('a seeded copy refuses every callerless guard by name, whatever the primary it was cut from', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    if (!arm) return; // the Rust arm is off: this case reads the store directly
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-access-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>; storedSeedId(): Promise<string | null> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-access', 'native-v1');
    await seededStore.importRelation('seed-access', 'pages', []);
    expect(await seededStore.storedSeedId()).toBe('seed-access');
    // Zero members: the page is plain, the brain unrestricted, so the callerless answers are the baseline's.
    await seeded.putPage('notes/open', page('Open'));
    const outcome = async (what: string, run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { const value = await run(); return `${what} served:${JSON.stringify(value)}`; } catch (e) { return `${what}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const outcomes = [
      await outcome('readPageHiddenFromCaller read', () => withEngineScope(seeded, () => seeded.readPageHiddenFromCaller('default', 'notes/open', { policy: 'read' }))),
      await outcome('readPageHiddenFromCaller access', () => withEngineScope(seeded, () => seeded.readPageHiddenFromCaller('default', 'notes/open', { policy: 'access' }))),
      await outcome('readCallerPageAccess access', () => withEngineScope(seeded, () => seeded.readCallerPageAccess([{ source_id: 'default', slug: 'notes/open' }], { policy: 'access' }))),
      await outcome('readPageWorldVisible', () => withEngineScope(seeded, () => seeded.readPageWorldVisible('default', 'notes/open'))),
    ];
    expect(outcomes[0]).toBe('readPageHiddenFromCaller read: engine_capability_missing:folder_rules_unseeded');
    expect(outcomes[1]).toBe('readPageHiddenFromCaller access: engine_capability_missing:folder_rules_unseeded');
    expect(outcomes[2]).toBe('readCallerPageAccess access: engine_capability_missing:folder_rules_unseeded');
    expect(outcomes[3]).toBe('readPageWorldVisible: engine_capability_missing:folder_rules_unseeded');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // A seeded copy of a RESTRICTED primary holds no folder rules (the seed copies no access_rules rows), so a
  // callerless access guard cannot judge by the copy's rulebook: the copy must refuse by name, the way a caller
  // record does. The SQL arms judge the real rulebook and hide the page, so a served answer from the copy is a
  // fail-open, never a parity match.
  test('a seeded copy of a restricted primary refuses the callerless access guards, which the real rulebook answers', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return; // the Rust arm is off: this case reads the store directly
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-restricted-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>; storedSeedId(): Promise<string | null> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-restricted', 'native-v1');
    await seededStore.importRelation('seed-restricted', 'pages', []);
    expect(await seededStore.storedSeedId()).toBe('seed-restricted');
    // The copy holds the page the rule covers, and none of the primary's rules.
    await seeded.putPage('notes/hidden', page('Hidden'));
    // The primary: a member, a restamped folder rule covering notes/hidden.
    for (const engine of [pgArm.engine]) {
      await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      await engine.putPage('notes/hidden', page('Hidden'));
      await engine.ensureAccessPolicyState('default');
      await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-hidden', prefix: 'notes/hidden', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/hidden'], revision: 1, actor: 'owner' });
      await engine.finishAccessRestamp('default');
    }
    // The SQL arms judge the real rulebook: the page is hidden, not readable, callerless.
    const hiddenPrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' }));
    const accessPrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.readCallerPageAccess([{ source_id: 'default', slug: 'notes/hidden' }], { policy: 'access' }));
    expect(hiddenPrimary).toBe(true);
    expect(accessPrimary.map(r => `${r.slug}:${r.readable === true}`)).toEqual(['notes/hidden:false']);
    const outcome = async (what: string, run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { const value = await run(); return `${what} served:${JSON.stringify(value)}`; } catch (e) { return `${what}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    // Callerless, and a restricted empty-identity caller: the copy must refuse folder_rules_unseeded for both.
    const outcomes = [
      await outcome('readPageHiddenFromCaller callerless', () => withEngineScope(seeded, () => seeded.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' }))),
      await outcome('readCallerPageAccess callerless', () => withEngineScope(seeded, () => seeded.readCallerPageAccess([{ source_id: 'default', slug: 'notes/hidden' }], { policy: 'access' }))),
      await outcome('readPageHiddenFromCaller empty identity', () => withEngineScope(seeded, () => withCallerAccess({ identity: [], privateReadableSources: [], hidePrivate: true, restricted: true }, () => seeded.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' })))),
    ];
    for (const outcome of outcomes) expect(outcome).toContain('engine_capability_missing:folder_rules_unseeded');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // The empty-input early returns (keyword count, keyword search, an empty
  // access list) answer 0 and [] on a native store, exactly as SQL does for an empty input, on every arm
  // byte-identically. A global owner-only mark cannot sit on a native Rust store through any engine member
  // (executeRaw refuses raw_sql; only a seeded copy carries marks), so the closed-mark half of the finding is
  // pinned at the adapter level in test/rust-engine-private-reads.test.ts, where the guard lives.
  parityTest('empty inputs answer 0 and [] on a native store, as SQL does, on every arm', { methods: ['putPage', 'countKeywordPages', 'searchKeywordPages', 'readCallerPageAccess'] }, async (engine) => {
    await engine.putPage('notes/plain', page('Plain'));
    // Callerless, excludePrivate, degenerate empty inputs: the SQL answer, no refusal.
    const count = await engine.countKeywordPages('   ', { excludePrivate: true });
    const search = await engine.searchKeywordPages('   ', { excludePrivate: true }, { limit: 10 });
    const access = await engine.readCallerPageAccess([], { policy: 'access' });
    expect(count).toBe(0);
    expect(search).toEqual([]);
    expect(access).toEqual([]);
    // Normalized cross-arm observables: the empty answers, nothing refused.
    return { count, search, access };
  });

  // The sweep of every callerless baseline that judges folder rules, on a seeded copy of a restricted primary:
  // every tier refuses by name — the hop after its lineage guard, the page and fact tiers through their members'
  // lineage guards — because the copy holds no rules or stamps to judge by and the copy must never serve what the
  // primary hides. The SQL arms and the native Rust primary answer the real rulebook (the hop is gone, the page is
  // hidden, the fact is 0).
  test('a seeded copy of a restricted primary refuses every rule-judging callerless read, which the real rulebook answers', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return; // the Rust arm is off: this case reads the store directly
    const seedPrimary = async (engine: BrainEngine): Promise<void> => {
      await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      await engine.putPage('notes/new', page('New'));
      await engine.putPage('notes/old', { type: 'note', title: 'Old', compiled_truth: 'old body', timeline: '', frontmatter: { merged_into: 'notes/new' } });
      await engine.putPage('notes/hidden', page('Hidden'));
      await engine.insertFacts([{ fact: 'the hidden page fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden', entity_slug: 'notes/hidden', visibility: 'world' } as never], { source_id: 'default' });
      await engine.ensureAccessPolicyState('default');
      await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-sweep', prefix: 'notes/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/old', 'notes/new', 'notes/hidden'], revision: 1, actor: 'owner' });
      await engine.finishAccessRestamp('default');
    };
    const seedCopyPages = async (engine: BrainEngine): Promise<void> => {
      await engine.putPage('notes/new', page('New'));
      await engine.putPage('notes/old', { type: 'note', title: 'Old', compiled_truth: 'old body', timeline: '', frontmatter: { merged_into: 'notes/new' } });
      await engine.putPage('notes/hidden', page('Hidden'));
      await engine.insertFacts([{ fact: 'the hidden page fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden', entity_slug: 'notes/hidden', visibility: 'world' } as never], { source_id: 'default' });
    };
    // The SQL arms and the native Rust primary answer the real rulebook: the retired page's hop is gone, the
    // folder-ruled page is hidden, its fact is 0.
    await resetArm(pgArm);
    await seedPrimary(pgArm.engine);
    await resetArm(arm);
    await seedPrimary(arm.engine);
    const hopPrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.readRetirementHop('default', 'notes/old', 'member_access'));
    const pagePrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.getPage('notes/hidden', { excludePrivate: true }));
    const titlesPrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.findPagesByTitles(['hidden'], ['default'], ['note'], { excludePrivate: true }));
    const factsPrimary = await withEngineScope(pgArm.engine, () => pgArm.engine.listFactsByEntity('default', 'notes/hidden', { excludePrivate: true } as never));
    const hopRust = await withEngineScope(arm.engine, () => arm.engine.readRetirementHop('default', 'notes/old', 'member_access'));
    expect(hopPrimary).toBe(null);
    expect(hopRust).toBe(null);
    expect(pagePrimary).toBe(null);
    expect(titlesPrimary.map(t => t.slug)).toEqual([]);
    expect(factsPrimary.length).toBe(0);
    // The copy: seeded (marked), the same pages and fact, none of the primary's rules.
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-sweep-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>; storedSeedId(): Promise<string | null> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-sweep', 'native-v1');
    await seededStore.importRelation('seed-sweep', 'pages', []);
    expect(await seededStore.storedSeedId()).toBe('seed-sweep');
    await seedCopyPages(seeded);
    const outcome = async (what: string, run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { const value = await run(); return `${what} served:${JSON.stringify(value)}`; } catch (e) { return `${what}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    // Every rule-judging callerless read refuses on the copy, by name: the hop after its lineage guard, the page
    // tier and the fact tier through their members' lineage guards. Only the shadow runner's comparison-only stamp
    // (test/helpers/shadow-seed-fixture.ts opens the comparison engines stamped) is exempt: the shadow child's
    // answers are comparison records, never answers a user sees.
    const outcomes = [
      await outcome('readRetirementHop member_access', () => withEngineScope(seeded, () => seeded.readRetirementHop('default', 'notes/old', 'member_access'))),
      await outcome('getPage excludePrivate', () => withEngineScope(seeded, () => seeded.getPage('notes/hidden', { excludePrivate: true }))),
      await outcome('findPagesByTitles excludePrivate', () => withEngineScope(seeded, () => seeded.findPagesByTitles(['hidden'], ['default'], ['note'], { excludePrivate: true }))),
      await outcome('listFactsByEntity excludePrivate', () => withEngineScope(seeded, () => seeded.listFactsByEntity('default', 'notes/hidden', { excludePrivate: true } as never))),
    ];
    for (const outcome of outcomes) expect(outcome).toContain('engine_capability_missing:folder_rules_unseeded');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // The access-only evaluators (the retirement hop's member-access form, the page-visibility guards) judge a
  // caller record's text by hand, so they need the same seeded-copy refusal the policy tiers have: a restricted
  // record replayed onto a seeded copy must refuse by name, never leak the row it would show.
  test('a seeded copy refuses the access-only evaluators a restricted record reaches', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return;
    await resetArm(arm);
    await resetArm(pgArm);
    await pgArm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    const record = await memberRecord(pgArm.engine, 'bob-example');
    expect(record.restricted).toBe(true);
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-evaluators-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>; storedSeedId(): Promise<string | null> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-evaluators', 'native-v1');
    await seededStore.importRelation('seed-evaluators', 'pages', []);
    expect(await seededStore.storedSeedId()).toBe('seed-evaluators');
    await seeded.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await seeded.putPage('partners/retired', page('Retired'));
    await seeded.putPage('partners/ruled', page('Ruled'));
    const refuse = async (what: string, run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { const out = await run(); return `${what} served: ${JSON.stringify(out).slice(0, 80)}`; }
      catch (e) { return `${what}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const outcomes = [
      await refuse('readRetirementHop', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.readRetirementHop('default', 'partners/retired', 'member_access')))),
      await refuse('readPageHiddenFromCaller', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.readPageHiddenFromCaller('default', 'partners/ruled', { policy: 'access' })))),
      await refuse('readCallerPageAccess', () => withEngineScope(seeded, () => withCallerAccess(record, () => seeded.readCallerPageAccess([{ source_id: 'default', slug: 'partners/ruled' }], { policy: 'access' })))),
    ];
    for (const outcome of outcomes) expect(outcome).toContain('engine_capability_missing:folder_rules_unseeded');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // A handle that was native stays native only until a seed writes to it: any seed transition (a fingerprint context,
  // an import, a hold, a replace) flips the cached flag, so a restricted record replayed after the seeding refuses.
  test('a native handle that a seed claims afterwards stops serving the restricted record', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return;
    await resetArm(arm);
    // Self-contained: the pg arm resets and seeds its own member, so the record is restricted however the file runs.
    await resetArm(pgArm);
    await pgArm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    // A hand-built reader record (no engine-scope schema note), the same form the reader-only canonical judges by.
    const record = { identity: ['member:bob-example'], privateReadableSources: [], hidePrivate: true, restricted: true } as never;
    const refuse = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const read = () => withEngineScope(arm.engine, () => withCallerAccess(record, () => arm.engine.findPagesByTitles(['plan'], ['default'], ['note'], { excludePrivate: true })));
    const before = await refuse(read);
    expect(before).toBe('served');
    // The handle's store takes a seed (the shadow child's write path): configure + import claim it.
    // Through the store handle the members use (its wrapper methods mark the seed transition), never the raw brain.
    const store = (arm.engine as unknown as { openStore(member: string): { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown> } }).openStore('importRelation');
    await store.configureSeedFingerprintContext('seed-late', 'native-v1');
    await store.importRelation('seed-late', 'pages', []);
    // After the seeding the same record must refuse: the store is a copy now, whatever it answered before.
    const after = await refuse(read);
    expect(after).toBe('engine_capability_missing:folder_rules_unseeded');
  }, 120_000);

  // A widened fact policy refuses by name: the fact tier's canonical must not skip a caller it cannot express
  // (mutant M11), so each widened record refuses before any fact row reads.
  test('a widened fact policy refuses by name, never skipping the canonical check', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    if (!arm) return;
    await resetArm(arm);
    await arm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await arm.engine.putPage('notes/plan', page('Plan'));
    const nativeStore = true; // the parity arm is native: its store resolves its own flag inside the policy
    const refuse = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    // A labelled-only caller: the fact policy renders the labelled-only conjunct, wider than the reader canonical.
    const labelled = { restricted: true, nativeStore };
    const widened: Array<[string, Record<string, unknown>]> = [
      ['labelled-only', { ...labelled, identity: ['member:bob-example'], labelledOnly: true, hidePrivate: true }],
      ['audience', { ...labelled, identity: [], audience: ['member:bob-example', 'member:eve-example'], audienceIdentities: [['member:bob-example'], ['member:eve-example']], hidePrivate: true }],
      ['owner', { ...labelled, identity: ['member:bob-example'], owner: true, ownerReadsRestricted: true, lineage: true, hidePrivate: true }],
      ['folder-rule-satisfied', { ...labelled, identity: ['member:bob-example'], satisfiedRuleIds: ['default:rule-x'], folderCoverage: [{ source_id: 'default', prefix: 'notes/' }], hidePrivate: true }],
    ];
    for (const [kind, access] of widened) {
      const outcome = await refuse(() => withEngineScope(arm.engine, () => withCallerAccess(access as never, () => arm.engine.listFactsByEntity('default', 'notes/plan', { excludePrivate: true } as never))));
      // The exact widened-policy refusal: a caller the fact canonical cannot express is refused before any row.
      expect(outcome.startsWith(`engine_capability_missing:${'excludePrivate for a caller whose member pages, grants or lineage widen the policy'}`) || outcome.includes('excludePrivate for a caller whose member pages, grants or lineage widen the policy')).toBe(true);
      expect({ kind, refused: outcome !== 'served' }).toEqual({ kind, refused: true });
    }
    // The reader-only form still serves: the refusal above is the widened-policy one, never the record-tier one.
    const reader = await refuse(() => withEngineScope(arm.engine, () => withCallerAccess({ ...labelled, identity: ['member:bob-example'], hidePrivate: true }, () => arm.engine.listFactsByEntity('default', 'notes/plan', { excludePrivate: true } as never))));
    expect(reader).toBe('served');
  }, 60_000);

  // A read that starts before a seed claim, resolving after it, cannot overwrite the seeded flag:
  // the seeded state is sticky, so the next restricted read still refuses.
  test('an in-flight seed-id read that resolves after a seed claim does not unseed the handle', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    if (!arm) return;
    await resetArm(arm);
    const record = { identity: ['member:bob-example'], privateReadableSources: [], hidePrivate: true, restricted: true } as never;
    const refuse = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const store = (arm.engine as unknown as { openStore(member: string): { brain: Record<string, unknown> } }).openStore('importRelation');
    const real = (store.brain.storedSeedId as (...a: unknown[]) => Promise<string | null>).bind(store.brain);
    let releaseRead: (() => void) | undefined;
    // Start a policy read: it awaits the held seed-id promise (the read is in flight).
    const read = () => withEngineScope(arm.engine, () => withCallerAccess(record, () => arm.engine.findPagesByTitles(['plan'], ['default'], ['note'], { excludePrivate: true })));
    // The held promise resolves with the PRE-claim answer (null: native), the stale value the in-flight read saw.
    let heldReadArrived: (() => void) | undefined;
    const readArrived = new Promise<void>(resolve => { heldReadArrived = resolve; });
    store.brain.storedSeedId = () => { heldReadArrived?.(); return new Promise(resolve => { releaseRead = () => resolve(null); }); };
    const inFlight = read();
    await readArrived;
    // The seed claim lands while the read is in flight (a fresh empty store: the import claims it).
    await (store as unknown as { configureSeedFingerprintContext(id: string, context: string): Promise<unknown> }).configureSeedFingerprintContext('seed-race', 'native-v1');
    await (store as unknown as { importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown> }).importRelation('seed-race', 'pages', []);
    // Resolve the in-flight read: it saw the pre-claim null answer.
    releaseRead?.();
    // The in-flight call's own outcome is pinned too (it read the pre-claim store): it refuses by name, never
    // serves, and never unseeds the handle for the calls after it.
    const inFlightOutcome = await refuse(() => inFlight);
    store.brain.storedSeedId = real;
    // The next restricted read must refuse: the seed claim is sticky, the stale in-flight answer cannot unseed it.
    // The in-flight call's own read refused (fail closed) before the flag was cached, so both answers refuse.
    const after = await refuse(read);
    expect(inFlightOutcome).toBe('engine_capability_missing:folder_rules_unseeded');
    expect(after).toBe('engine_capability_missing:folder_rules_unseeded');
  }, 120_000);

  // The default single-user shape (an unrestricted brain: no members, no rules) serves every reader-only and
  // access-only call the SQL engines serve (carbon MUST 3): the canonical renders the record's own restricted flag.
  parityTest('an unrestricted native brain serves every reader-only and access-only call the SQL engines serve', { methods: ['putPage', 'sealChunks', 'insertFacts', 'findPagesByTitles', 'listWantedPages', 'scanExactBatch', 'readExactSnippetChunks', 'readRetirementHop', 'readPageHiddenFromCaller', 'readCallerPageAccess', 'listFactsByEntity', 'getOntology'] }, async (engine) => {
    await engine.putPage('notes/open', page('Open'));
    await engine.sealChunks('notes/open', [chunk(0, 'open body of the plan')]);
    await engine.insertFacts([{ fact: 'open body of the plan', row_num: 1, source: 'test', source_markdown_slug: 'notes/open', entity_slug: 'notes/open', visibility: 'world' } as never], { source_id: 'default' });
    const caller = await withEngineScope(engine, () => remoteCallerAccess(engine, undefined, undefined, 'http', null, undefined, true));
    expect(caller.restricted).toBe(false);
    const serve = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
      try { return await run(); } catch (e) { throw new Error(`${what} refused on an unrestricted brain: ${(e as Error).message}`); }
    };
    const under = async <T>(run: () => Promise<T>): Promise<T> => withEngineScope(engine, () => withCallerAccess(caller, run));
    const titles = await serve('findPagesByTitles', () => under(() => engine.findPagesByTitles(['open'], ['default'], ['note'], { excludePrivate: true })));
    const wanted = await serve('listWantedPages', () => under(() => engine.listWantedPages({ sourceId: 'default', limit: 10, offset: 0, excludePrivate: true })));
    const scanned = await serve('scanExactBatch', () => under(() => engine.scanExactBatch({ phrase: 'open body', caseSensitive: false, excludeSlugPrefixes: [], excludePrivate: true, remote: false, limit: 10, deadlineMs: Date.now() + 60_000 }, 0, 10, 10_000)));
    const snap = await serve('readPageSnapshot', () => under(() => engine.readPageSnapshot('notes/open', { excludePrivate: true })));
    const planId = Number((snap?.page as { id: number } | undefined)?.id);
    const snippets = await serve('readExactSnippetChunks', () => under(() => engine.readExactSnippetChunks([{ pageId: planId, chunkIndex: 0, snippet: 'open body' }], { excludePrivate: true })));
    const hop = await serve('readRetirementHop member_access', () => under(() => engine.readRetirementHop('default', 'notes/open', 'member_access')));
    await serve('readRetirementHop caller', () => under(() => engine.readRetirementHop('default', 'notes/open', 'caller')));
    const hiddenAccess = await serve('readPageHiddenFromCaller access', () => under(() => engine.readPageHiddenFromCaller('default', 'notes/open', { policy: 'access' })));
    await serve('readPageHiddenFromCaller read', () => under(() => engine.readPageHiddenFromCaller('default', 'notes/open', { policy: 'read' })));
    const access = await serve('readCallerPageAccess access', () => under(() => engine.readCallerPageAccess([{ source_id: 'default', slug: 'notes/open' }], { policy: 'access' })));
    const facts = await serve('listFactsByEntity', () => under(() => engine.listFactsByEntity('default', 'notes/open', { excludePrivate: true } as never)));
    const ontology = await serve('getOntology', () => under(() => engine.getOntology('notes/open', { excludePrivate: true } as never)));
    // Normalized cross-arm observables, non-empty where the arm serves rows: every arm must return the same bytes.
    return {
      titles: titles.map(t => t.slug),
      wantedTotal: wanted?.total ?? null,
      scannedSlugs: (scanned ?? []).map(r => String((r as { slug?: unknown }).slug ?? '')),
      snippets: snippets.map(s => String((s as unknown as Record<string, unknown>).chunk_text ?? '')),
      hop: hop?.slug ?? null,
      hiddenAccess,
      accessRows: access.map(r => `${r.source_id}/${r.slug}:${r.readable === true}`),
      facts: facts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
      ontology: ontology.map(o => String((o as unknown as Record<string, unknown>).dimension ?? '')),
    };
  });

  // A captured record judges by its own coverage snapshot (carbon MUST 4): a pending prefix applied AFTER the
  // record was captured hides nothing for the SQL engines, and the Rust arm must answer the same.
  parityTest('a captured record answers by its own coverage, not the pending prefixes applied after it', { methods: ['insertAccessMember', 'putPage', 'insertFacts', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'findPagesByTitles', 'readRetirementHop', 'readPageHiddenFromCaller', 'listFactsByEntity'] }, async (engine) => {
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('partners/plan', page('Partners'));
    await engine.insertFacts([{ fact: 'the partners plan is ready', row_num: 1, source: 'test', source_markdown_slug: 'partners/plan', entity_slug: 'partners/plan', visibility: 'world' } as never], { source_id: 'default' });
    // The record is captured FIRST (no rule, no pending): its own coverage snapshot is empty. The pending prefix
    // lands AFTER the capture and no restamp runs, so the captured record answers by its own snapshot and the
    // pending rule hides nothing for it (the restamped shape is the reader-only case's).
    const bob = await memberRecord(engine, 'bob-example');
    await engine.ensureAccessPolicyState('default');
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r1', prefix: 'partners/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['partners/'], revision: 1, actor: 'owner' });
    const under = async <T>(run: () => Promise<T>): Promise<T> => withEngineScope(engine, () => withCallerAccess(bob, run));
    const titles = await under(() => engine.findPagesByTitles(['partners'], ['default'], ['note'], { excludePrivate: true }));
    const hop = await under(() => engine.readRetirementHop('default', 'partners/plan', 'member_access'));
    const hidden = await under(() => engine.readPageHiddenFromCaller('default', 'partners/plan', { policy: 'access' }));
    const facts = await under(() => engine.listFactsByEntity('default', 'partners/plan', { excludePrivate: true } as never));
    expect(titles.map(t => t.slug)).toEqual(['partners/plan']);
    expect(hop?.slug ?? null).toBe('partners/plan');
    expect(hidden).toBe(false);
    expect(facts.length).toBe(1);
    return {
      titles: titles.map(t => t.slug), hop: hop?.slug ?? null, hidden,
      facts: facts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
    };
  });

  // An unrestricted record (open: true, the short form the store judges with `open`) hides a page that names readers,
  // even the record's own identity: the record's coverage is empty, and the store must judge by it, never by the
  // live reader form (which would name the identity and fail open). Every family hides the page on every arm.
  parityTest('an unrestricted record that names a reader still hides the page that names them, in every family', { methods: ['putPage', 'insertFacts', 'findPagesByTitles', 'readRetirementHop', 'readPageHiddenFromCaller', 'listFactsByEntity', 'getPage', 'readPageSnapshot', 'listPages'] }, async (engine) => {
    await engine.putPage('notes/open', page('Open'));
    await engine.putPage('notes/bob-only', { type: 'note', title: 'Bob Only', compiled_truth: 'bob only body', timeline: '', frontmatter: { readable_by: ['member:bob-example'] } });
    // The fact's provenance page is open (no readers); its entity is the page that names the reader, so the
    // entity check is the only thing that can hide it (the family neon's fail-open repro used).
    await engine.insertFacts([{ fact: 'the bob only fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/open', entity_slug: 'notes/bob-only', visibility: 'world' } as never], { source_id: 'default' });
    // A hand-built unrestricted record carrying the identity the page names: the same shape a remote caller's
    // record has on an unrestricted brain (restricted false, an identity, no folders).
    const record = { identity: ['member:bob-example'], privateReadableSources: [] as string[], hidePrivate: true, restricted: false };
    const under = async <T>(run: () => Promise<T>): Promise<T> => withEngineScope(engine, () => withCallerAccess(record, run));
    const titles = await under(() => engine.findPagesByTitles(['bob only'], ['default'], ['note'], { excludePrivate: true }));
    const hop = await under(() => engine.readRetirementHop('default', 'notes/bob-only', 'member_access'));
    const hidden = await under(() => engine.readPageHiddenFromCaller('default', 'notes/bob-only', { policy: 'access' }));
    const facts = await under(() => engine.listFactsByEntity('default', 'notes/bob-only', { excludePrivate: true } as never));
    // The page-row family (the callerRecord branch's open stamp, M27e): the page that names the reader answers
    // nothing to getPage or readPageSnapshot, and listPages lists only the open page.
    const pageRow = await under(() => engine.getPage('notes/bob-only', { excludePrivate: true }));
    const snapRow = await under(() => engine.readPageSnapshot('notes/bob-only', { excludePrivate: true }));
    const listed = await under(() => engine.listPages({ limit: 10, sort: 'slug', excludePrivate: true }));
    expect(titles.map(t => t.slug)).toEqual([]);
    expect(hop ?? null).toBe(null);
    expect(hidden).toBe(true);
    expect(facts.length).toBe(0);
    expect(pageRow).toBe(null);
    expect(snapRow).toBe(null);
    expect(listed.map(p => p.slug)).toEqual(['notes/open']);
    // Normalized cross-arm observables: the page and its fact stay hidden in every family, page rows included.
    return {
      titles: titles.map(t => t.slug),
      hop: hop?.slug ?? null,
      hidden,
      facts: facts.map(f => String((f as unknown as Record<string, unknown>).fact ?? '')),
      pageRow: pageRow === null ? null : 'served',
      snapRow: snapRow === null ? null : 'served',
      listed: listed.map(p => p.slug),
    };
  });

  // The world read under both privacy-relax settings (the operator escape hatch and the config opt-out): the plain
  // fragment it renders is its own callerless baseline, so a relaxed caller form must not turn the read into a
  // refusal. A public page answers true, a private page false (the relax widens only remote caller reads, never the
  // world read), and a live pending prefix false on every arm.
  parityTest('the world read answers under both privacy relax settings, and the live pending prefix narrows it, on every arm', { methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'readPageWorldVisible', 'getPage'] }, async (engine) => {
    // Earlier cases in this file capture caller records, which joins their engines to private-visibility's
    // process-global expose/strict sets; the case resets the cache so its own setConfig call is the only
    // relaxation in force (the helper exists for exactly this isolation).
    const { __resetPrivateVisibilityCacheForTests } = await import('../../src/core/search/private-visibility.ts');
    __resetPrivateVisibilityCacheForTests();
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage('notes/pub', page('Pub'));
    await engine.putPage('notes/priv', { type: 'note', title: 'Priv', compiled_truth: 'priv body', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.putPage('notes/pending/plan', page('Pending Plan'));
    await engine.ensureAccessPolicyState('default');
    // No finishAccessRestamp: the prefix stays live and pending, so the world read must see the narrowing.
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-pending', prefix: 'notes/pending/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/pending/'], revision: 1, actor: 'owner' });
    const answers = async (): Promise<{ pub: boolean | null; priv: boolean | null; pending: boolean | null }> => ({
      pub: await engine.readPageWorldVisible('default', 'notes/pub'),
      priv: await engine.readPageWorldVisible('default', 'notes/priv'),
      pending: await engine.readPageWorldVisible('default', 'notes/pending/plan'),
    });
    // The page read under relax (D8a): the caller form's relaxed baseline matches, so a private page answers to
    // getPage on every arm (the SQL renders privatePagesFilterForCaller, whose callerless privacy conjunct the
    // relax drops), never a refusal.
    const pageAnswer = async (): Promise<string | null> => {
      const row = await engine.getPage('notes/priv', { excludePrivate: true });
      return row ? String((row as unknown as { slug?: string }).slug ?? 'served') : null;
    };
    const plain = await answers();
    expect(plain).toEqual({ pub: true, priv: false, pending: false });
    // The operator escape hatch (withEnv restores the prior value, also on a throw).
    const relaxed = await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, answers);
    expect(relaxed).toEqual({ pub: true, priv: false, pending: false });
    const relaxedPage = await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, pageAnswer);
    expect(relaxedPage).toBe('notes/priv');
    // The config opt-out. In production a remote request start calls remotePrivacyRelaxed(engine) once, which
    // reads the config key and joins the engine to the process registry (exposeEngines) that processPrivacyRelaxed
    // then reads — the parity case does the same call, so the callerless rendering relaxes exactly as production
    // does, and the caller-form getPage answers on every arm (the registry gap earlier was only the missing call).
    await engine.setConfig('search.remote_private_pages', 'visible');
    const { remotePrivacyRelaxed } = await import('../../src/core/search/private-visibility.ts');
    expect(await remotePrivacyRelaxed(engine)).toBe(true);
    const configured = await answers();
    expect(configured).toEqual({ pub: true, priv: false, pending: false });
    const configuredPage = await pageAnswer();
    expect(configuredPage).toBe('notes/priv');
    return { plain, relaxed, configured, relaxedPage, configuredPage };
  });

  // Every seed transition flips the handle's cached native flag on its own (M17a-e): each wrapper is tested
  // separately on a fresh native handle, so dropping markStoreSeeded from any one of them fails exactly its case.
  test('each seed transition wrapper alone flips a cached-native handle to seeded', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    if (!arm) return;
    const { storeNativeCached } = await import('../../src/core/rust-engine/store-members/private-provenance.ts');
    // One transition per fresh native handle: each wrapper must flip the handle to seeded on its own.
    for (const name of ['importRelation', 'configureSeedFingerprintContext', 'holdOwnerOnly', 'replaceRelationRows', 'replaceInterval']) {
      await resetArm(arm);
      const wrapper = (arm.engine as unknown as { openStore(member: string): Record<string, (...a: unknown[]) => Promise<unknown>> }).openStore(name);
      const raw = (arm.engine as unknown as { openStore(member: string): { brain: object } }).openStore('findPagesByTitles').brain;
      expect(await storeNativeCached(raw as never)).toBe(true); // a fresh native handle, cached true
      // The transition runs through the store wrapper (its method marks the seed) and may legitimately refuse for
      // unrelated reasons (a seed that was never configured): the flag must flip regardless, before that check.
      await (wrapper[name] as (...a: unknown[]) => Promise<unknown>).call(wrapper, `seed-${name}`).then(() => undefined, () => undefined);
      const flipped = await storeNativeCached(raw as never);
      expect({ name, flipped }).toEqual({ name, flipped: false });
    }
  }, 120_000);

  // A transaction's brain shares the root store's native-or-seeded flag (bindStoreNativeRoot): a seed transition
  // fired on the root store while the transaction is live flips the transaction's answer with it, so the next
  // restricted read inside the transaction refuses instead of serving off the transaction's own stale flag.
  test('a seed transition while a transaction is live flips the transaction with the root store', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    if (!arm) return; // the Rust arm is off: this case reads the store directly
    await resetArm(arm);
    await arm.engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await arm.engine.putPage('notes/tx-plan', page('Tx Plan'));
    const record = await memberRecord(arm.engine, 'bob-example');
    expect(record.restricted).toBe(true);
    const outcome = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const engine = arm.engine as unknown as {
      transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T>;
      openStore(member: string): Record<string, (...a: unknown[]) => Promise<unknown>>;
    };
    const read = (tx: BrainEngine) => withEngineScope(arm.engine, () => withCallerAccess(record, () => tx.findPagesByTitles(['tx-plan'], ['default'], ['note'], { excludePrivate: true })));
    const result = await engine.transaction(async (tx) => {
      const before = await outcome(() => read(tx));
      // Fire a seed claim on the ROOT store while the transaction is live. It is not awaited inside the
      // transaction (the writer lock the transaction holds would block its store write); markStoreSeeded runs
      // synchronously on the call, so the flag flips before the next read either way.
      const claim = engine.openStore('configureSeedFingerprintContext').configureSeedFingerprintContext('seed-tx', 'native-v1').catch(() => undefined);
      const after = await outcome(() => read(tx));
      return { before, after, claim };
    });
    await result.claim;
    expect(result.before).toBe('served');
    expect(result.after).toBe('engine_capability_missing:folder_rules_unseeded');
  }, 60_000);
  // must2-1 item 1: inside a transaction of a SEEDED copy, a restricted:false caller refuses folder_rules_unseeded
  // by the seed signal (transactions.ts refuses storedSeedId inside a transaction, so the check must read the
  // outer store's cached flag through the root binding, never throw and never fail open); inside a transaction
  // of a NATIVE store the same caller keeps reading.
  test('a restricted:false caller inside a transaction of a seeded copy refuses by the seed signal, and reads on a native one', async () => {
    const arm = arms().find((a) => a.backend === 'rust');
    const pgArm = arms().find((a) => a.backend === 'pglite');
    if (!arm || !pgArm) return; // the Rust arm is off: this case reads the store directly
    const outcome = async (run: () => Promise<unknown>): Promise<string> => {
      const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
      try { await run(); return 'served'; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    const open = { identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false };
    const read = (engine: unknown) => withEngineScope(engine as BrainEngine, () => withCallerAccess(open, () => (engine as BrainEngine).getPage('notes/tx-plan', { excludePrivate: true })));
    // A transaction of a native store: the caller reads.
    await resetArm(arm);
    await arm.engine.putPage('notes/tx-plan', page('Tx Plan'));
    const nativeEngine = arm.engine as unknown as { transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> };
    const nativeInside = await nativeEngine.transaction(async (tx) => outcome(() => read(tx)));
    expect(nativeInside).toBe('served');
    // A transaction of a seeded copy: the same caller refuses by name (the flag rides the root binding).
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join(tmpdir(), 'p6b-seeded-tx-'));
    const seeded = openRustEngine({ addon, databasePath: dir });
    await seeded.connect({ engine: 'pglite', database_path: dir } as never);
    await seeded.initSchema();
    const seededStore = (seeded as unknown as { openStore(member: string): { brain: { configureSeedFingerprintContext(id: string, context: string): Promise<unknown>; importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown> } } }).openStore('importRelation').brain;
    await seededStore.configureSeedFingerprintContext('seed-tx-open', 'native-v1');
    await seededStore.importRelation('seed-tx-open', 'pages', []);
    await seeded.putPage('notes/tx-plan', page('Tx Plan'));
    const seededEngine = seeded as unknown as { transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> };
    const seededInside = await seededEngine.transaction(async (tx) => {
      // (T1b) The RustStore wrapper's own seed-id read refuses inside a transaction (transactions.ts), so a
      // policy that goes through the wrapper fails closed at its source, never reads the copy as native.
      const wrapperOutcome = await outcome(() => (tx as unknown as { openStore(member: string): { storedSeedId(): Promise<unknown> } }).openStore('getPage').storedSeedId());
      expect(wrapperOutcome).toContain('engine_capability_missing');
      return outcome(() => read(tx));
    });
    expect(seededInside).toBe('engine_capability_missing:folder_rules_unseeded');
    await seeded.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  // The parity cases this file runs must compare on the Rust arm exactly as they do today: a case that starts
  // refusing instead of comparing (or the reverse) changes these counts, and the change is the regression, not a
  // pass. `rustArmTally` counts what this file's own parity cases did.
  test('the Rust arm compares and refuses the same number of cases as it does today', () => {
    if (!rustArmRequested()) return;
    const tally = rustArmTally('test/engine-parity/snapshot-record-privacy.test.ts');
    expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
      .toEqual({ compared: 11, refused: 2, diverged: 0 });
  });
});
