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
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { hasPendingMigrations } from '../../src/core/migrate.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';

const { parityTest } = parityArms(testBackends());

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

describe('engine parity: snapshot overlay and caller records under excludePrivate', () => {
  parityTest('readPageSnapshot under excludePrivate strikes a purged claim, as the SQL overlay does', { methods: ['putPage', 'insertFacts', 'insertPageFactPurges', 'readPageSnapshot'] }, async engine => {
    const slug = 'people/erin-example';
    await engine.putPage(slug, page('Erin'));
    await engine.insertFacts([{ fact: 'Purged secret claim about Erin', row_num: 1, source: 'test', source_markdown_slug: slug, entity_slug: slug, visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertPageFactPurges('default', slug, '00000000-0000-0000-0000-000000000001', 'test');
    const snapshot = await engine.readPageSnapshot(slug, { excludePrivate: true });
    expect(snapshot === null || CLAIM.test(snapshot.page.compiled_truth)).toBe(false);
    return { claimVisible: snapshot !== null && CLAIM.test(snapshot.page.compiled_truth), markers: (snapshot?.withdrawals ?? []).map(w => ({ visibility: w.visibility, purged: w.purged === true })) };
  });

  parityTest('readPageSnapshot under excludePrivate erases a page hit by a star global purge', { methods: ['putPage', 'insertFacts', 'insertPageFactPurges', 'readPageSnapshot'] }, async engine => {
    const slug = 'notes/global-purge-example';
    await engine.putPage(slug, page('Global'));
    await engine.insertFacts([{ fact: 'Purged secret claim about Global', row_num: 1, source: 'test', source_markdown_slug: slug, entity_slug: null, visibility: 'world' } as never], { source_id: 'default' });
    await engine.insertPageFactPurges('default', slug, '00000000-0000-0000-0000-000000000002', 'test');
    const snapshot = await engine.readPageSnapshot(slug, { excludePrivate: true });
    expect(snapshot === null || CLAIM.test(snapshot.page.compiled_truth)).toBe(false);
    expect(snapshot === null || (snapshot.globalPurges?.count ?? 0) === 0 || snapshot.globalPurges!.world_only === true).toBe(true);
    return { claimVisible: snapshot !== null && CLAIM.test(snapshot.page.compiled_truth), globalPurges: snapshot?.globalPurges?.count ?? null };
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
});
