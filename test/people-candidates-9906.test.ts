/**
 * #9906: gbrain people candidates | promote | reject | hold | undo.
 *
 * Protects: discovery from a chat brain built by real extraction (injected extractor, no provider call): a recurring full
 * name, a relationship and a first name are listed, one-conversation names are counted below the thresholds; the dry-run
 * count equals the moved count; promote creates a private, database-only page and moves exactly the previewed rows, and
 * undo moves them back and deletes the page; a stale --expect refuses; world facts never move to a private page; a held
 * name moves only by --facts and never to a page that would answer for it; reject hides a candidate with a name-free,
 * database-only decision; a purge invalidates the receipt and undo refuses; a second promote of a candidate is busy;
 * only the trusted local owner may run any of it.
 * Seams: injected extractor; PGLite with no repository, and Postgres through testBackends().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { candidateId, groupCandidateFacts, listCandidates, type CandidateFact } from '../src/core/people/candidates.ts';
import { nameMentions } from '../src/core/people/names.ts';
import { planPromote } from '../src/core/people/plan.ts';
import { promote, readReceipt, undoPromote } from '../src/core/people/promote.ts';
import { recordPeopleVerdict } from '../src/core/people/decisions.ts';
import { assertPeopleOwner } from '../src/core/people/access.ts';
import { sweepPeopleStores } from '../src/core/people/purge.ts';
import { identityHome, reconcileDecisions } from '../src/core/entities/identity-decisions.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withCoordinatedWrite, withTrustBackfill } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

let engine: BrainEngine;
const SRC = 'default';

const fact = (text: string, entity: string | null): ExtractedFact =>
  ({ fact: text, kind: 'fact', entity_slug: entity, confidence: 0.9, source: 'test', notability: 'high' }) as ExtractedFact;

/** One conversation page per day, each extracted with its own facts. */
const CHATS: Array<{ slug: string; date: string; facts: ExtractedFact[] }> = [
  { slug: 'conversations/2026-03-01/chat-a', date: '2026-03-01', facts: [fact('Alice Example joined Acme Example as head of design.', 'Alice Example'),
    fact('Alice Example prefers morning meetings.', 'Alice Example'), fact('My sister moved to Porto.', null), fact('Carol called about the trip.', null)] },
  { slug: 'conversations/2026-03-04/chat-b', date: '2026-03-04', facts: [fact('Alice Example is hiring two designers.', 'Alice Example'),
    fact('Alice Example lives near the river.', 'Alice Example'), fact('My sister started a bakery.', null), fact('Bob Example fixed the car brakes.', 'Bob Example'),
    fact('Carol is bringing snacks.', null)] },
  { slug: 'conversations/2026-03-08/chat-c', date: '2026-03-08', facts: [fact('Alice Example runs on Sundays.', 'Alice Example'),
    fact('Alice Example recommended a book on typography.', 'Alice Example'), fact('My sister adopted a dog.', null), fact('Carol sent the photos.', null)] },
  { slug: 'conversations/2026-03-12/chat-d', date: '2026-03-12', facts: [fact('Alice Example is planning a trip to Kyoto.', 'Alice Example'),
    fact('Alice Example likes green tea.', 'Alice Example'), fact('Alice Example has a cat named Pixel.', 'Alice Example'),
    fact('My sister visits in April.', null), fact('My sister hates flying.', null), fact('Carol booked the hotel.', null), fact('Carol paid the deposit.', null)] },
];

async function buildChatBrain(visibility: 'private' | 'world' = 'private') {
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.setConfig('facts.default_visibility', visibility);
  await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
  for (const chat of CHATS) {
    await engine.putPage(chat.slug, { type: 'conversation' as never, title: `Conversation ${chat.date}`, timeline: '', frontmatter: { date: chat.date },
      effective_date: new Date(chat.date), effective_date_source: 'date',
      compiled_truth: chat.facts.map((f, i) => `**user** (${chat.date} 9:0${i} AM): ${f.fact}`).join('\n') }, { sourceId: SRC });
    await disposePersistenceConsumer(engine);
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, { sourceId: SRC, slugs: [chat.slug], sleepMs: 0, overrideDisabled: true, workers: 1,
        extractor: async () => chat.facts.map(f => ({ ...f })) });
    } finally { spy.mockRestore(); }
  }
}

const ctx = (): OperationContext => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: SRC,
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const facts = (where: string) => engine.executeRaw<{ id: number; fact: string; entity_slug: string | null; context: string | null; visibility: string }>(
  `SELECT id, fact, entity_slug, context, visibility FROM facts WHERE source_id = '${SRC}' AND source LIKE 'cli:extract-conversation-facts%' AND fact NOT LIKE 'EXTRACTION_%' AND ${where} ORDER BY id`);
const quiet = async <T>(fn: () => Promise<T>) => {
  const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try { return await fn(); } finally { spy.mockRestore(); }
};

/** An owner page as owner-source sync leaves it: imported from markdown with aliases and a tag, a structured timeline entry, and the operator_curated tier. */
const OWNER_PAGE = 'people/alice-example-design';
async function seedOwnerPage() {
  const file = '---\ntype: person\ntitle: Alice Example (design)\nvisibility: private\naliases:\n  - A. E.\ntags: [vip]\n---\n# Alice\nLeads design at Acme Example.\n';
  expect((await importFromContent(engine, OWNER_PAGE, file, { noEmbed: true, sourceId: SRC })).status).toBe('imported');
  await engine.addTimelineEntry(OWNER_PAGE, { date: '2025-11-02', summary: 'First met at the offsite', source: 'owner' }, { sourceId: SRC });
  await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () => withTrustBackfill(tx, () =>
    tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = $1 AND slug = $2", [SRC, OWNER_PAGE])), TEST_WRITE_ATTRIBUTION));
}
/** What a label-only alias write must keep: tier, frontmatter, body, structured timeline, tag sources; and the lowering proposals filed. */
async function ownerPageState() {
  const [page] = await engine.executeRaw<{ id: number; tier: string; frontmatter: Record<string, unknown>; compiled_truth: string; timeline: string }>(
    `SELECT id, trust_tier::text AS tier, frontmatter, compiled_truth, COALESCE(timeline, '') AS timeline FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [SRC, OWNER_PAGE]);
  const tags = await engine.executeRaw(`SELECT tag, tag_source FROM tags WHERE page_id = $1 ORDER BY tag`, [page!.id]);
  const timeline = await engine.executeRaw(`SELECT date::text AS date, summary FROM timeline_entries WHERE page_id = $1 ORDER BY id`, [page!.id]);
  const lowerings = await engine.executeRaw(`SELECT action FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1`, [page!.id]);
  const { id: _id, ...rest } = page!;
  return { ...rest, tags, timeline, lowerings };
}

// Real extraction writes "User's sister" and keys some rows user-s-sister or user-s-father: one relationship, not three groups.
test('a relationship groups across the extractor phrasings and its relationship-shaped name keys', () => {
  expect(nameMentions('User and their sister are planning a trip.').map(m => m.key)).toEqual(['relationship/sister']);
  expect(nameMentions("User's dad started learning to paint.").map(m => m.key)).toEqual(['relationship/father']);
  const row = (id: number, fact: string, entity_slug: string | null) => ({ id, fact, entity_slug, page: 'conversations/c', conversation: 'conversations/c',
    observed_at: '2026-03-01', visibility: 'private', user_attributed: true, path: entity_slug ? 'name_key' : 'mention', revision: 'r', dimension: null, superseded_by: null }) as CandidateFact;
  const { groups } = groupCandidateFacts([row(1, "User's sister moved away.", null), row(2, "User's sister got a promotion.", 'user-s-sister'),
    row(3, "User's father wants to visit.", 'user-s-father'), row(4, 'Maya Example closed the round.', 'maya-example')]);
  expect([...groups.keys()].sort()).toEqual(['maya-example', 'relationship/father', 'relationship/sister']);
  expect([...groups.get('relationship/sister')!.facts.keys()]).toEqual([1, 2]);
});

for (const backend of testBackends()) {
  describe(backend, () => {
    let pglite: PGLiteEngine | undefined;
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let close: (() => Promise<void>) | undefined;
    beforeAll(async () => {
      if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
    }, 120_000);
    afterAll(async () => { await template?.dispose(); await pglite?.disconnect(); });
    beforeEach(async () => {
      if (pglite) { engine = pglite; await resetPgliteState(pglite); }
      else { const c = await template!.clone(); engine = c.engine; close = c.close; }
    }, 60_000);
    afterEach(async () => { if (close) { await disposePersistenceConsumer(engine); await close(); close = undefined; } });

    test('discovery lists the recurring name, the relationship and the first name; a one-off name is below the thresholds', async () => {
      await buildChatBrain();
      const report = await listCandidates(engine, SRC);
      const byKey = new Map(report.candidates.map(c => [c.key, c]));
      expect([...byKey.keys()].sort()).toEqual(['alice-example', 'first-name/carol', 'relationship/sister']);
      const alice = byKey.get('alice-example')!;
      expect([alice.kind, alice.facts.length, alice.conversations.length, alice.span_days, alice.paths.name_key]).toEqual(['full_name', 9, 4, 11, 9]);
      expect(byKey.get('relationship/sister')!.kind).toBe('relationship');
      expect(byKey.get('first-name/carol')!.kind).toBe('first_name_only');
      expect(report.diagnostics.groups_below_threshold).toBeGreaterThan(0);
      expect(alice.candidate_id).toBe(candidateId(SRC, 'alice-example'));
    });

    test('promote creates a private, database-only page with exactly the previewed rows; undo moves them back and deletes it', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect(preview.status).toBe('would_promote');
      expect(preview.target).toBe('people/alice-example');
      const planned = preview.plan!.moves.map(m => m.id);
      expect(planned).toHaveLength(9);
      const before = await facts(`id = ANY(ARRAY[${planned.join(',')}]::bigint[])`);
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      expect([done.status, done.page, done.moved]).toEqual(['promoted', 'created', planned]);
      const page = await engine.executeRaw<{ type: string; title: string; frontmatter: Record<string, unknown>; source_path: string | null }>(
        `SELECT type, title, frontmatter, source_path FROM pages WHERE source_id = '${SRC}' AND slug = 'people/alice-example' AND deleted_at IS NULL`);
      expect(page).toHaveLength(1);
      expect([page[0]!.type, page[0]!.title, page[0]!.frontmatter.visibility, page[0]!.frontmatter.promoted_from_candidate, page[0]!.source_path])
        .toEqual(['person', 'Alice Example', 'private', id, null]);
      const moved = await facts(`id = ANY(ARRAY[${planned.join(',')}]::bigint[])`);
      expect(moved.every(f => f.entity_slug === 'people/alice-example' && f.context?.includes(`entity promoted from candidate ${id}`))).toBe(true);
      const receipt = (await readReceipt(engine, done.receipt_id!))!;
      expect([receipt.state, receipt.step]).toEqual(['committed', 'done']);
      expect((await listCandidates(engine, SRC)).candidates.map(c => c.key)).not.toContain('alice-example');
      const again = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      expect(again.status).toBe('already_promoted');

      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.status, undone.restored, undone.skipped, undone.page]).toEqual(['undone', planned, [], 'deleted']);
      expect(await facts(`id = ANY(ARRAY[${planned.join(',')}]::bigint[])`)).toEqual(before);
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example' AND deleted_at IS NULL`)).toEqual([]);
      expect((await readReceipt(engine, done.receipt_id!))!.state).toBe('undone');
      expect((await quiet(() => undoPromote(ctx(), done.receipt_id!))).status).toBe('already_undone');
    });

    test('a stale or missing --expect refuses and writes nothing', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id })).rejects.toMatchObject({ code: 'people_promote_refused', reason: 'expect_required' });
      const narrowed = await promote(ctx(), { sourceId: SRC, candidate: id, facts: preview.plan!.moves.slice(0, 2).map(m => m.id), dryRun: true });
      expect(narrowed.digest).not.toBe(preview.digest);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, facts: preview.plan!.moves.slice(0, 2).map(m => m.id), expect: preview.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      await engine.executeRaw(`UPDATE facts SET context = 'edited' WHERE id = $1`, [preview.plan!.moves[0]!.id]);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest })).rejects.toMatchObject({ code: 'preview_changed' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM people_promotion_receipts')).toEqual([]);
    });

    test('world facts never move to a private page: listed ineligible, and nothing movable writes nothing', async () => {
      await buildChatBrain('world');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), dryRun: true });
      expect(preview.plan!.moves).toEqual([]);
      expect(new Set(preview.plan!.ineligible.map(i => i.reason))).toEqual(new Set(['world_to_private']));
      expect(preview.plan!.blocked?.reason).toBe('no_movable_rows');
      await expect(promote(ctx(), { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });
    });

    test('a relationship needs --slug and --name, then promotes its no-person rows', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'relationship/sister');
      const bare = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect(bare.plan!.blocked?.reason).toBe('needs_slug_and_name');
      const opts = { sourceId: SRC, candidate: id, slug: 'people/erin-example', name: 'Erin Example' };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      expect([preview.plan!.blocked, preview.plan!.moves.length]).toEqual([null, 5]);
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      expect(done.moved).toHaveLength(5);
      expect((await facts(`entity_slug = 'people/erin-example'`)).map(f => f.fact)).toContain('My sister moved to Porto.');
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect(undone.restored).toHaveLength(5);
      expect(await facts(`entity_slug = 'people/erin-example'`)).toEqual([]);
    });

    test('merge into an existing private page adds only the approved alias, and undo removes it', async () => {
      await buildChatBrain();
      await engine.putPage('people/alice-example-design', { type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '',
        frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');
      const opts = { sourceId: SRC, candidate: id, into: 'people/alice-example-design', aliases: ['Alice Example'] };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      expect(preview.plan!.blocked).toBeNull();
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      expect([done.page, done.moved.length]).toEqual(['aliases_added', 9]);
      const fm = async () => (await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(`SELECT frontmatter FROM pages WHERE slug = 'people/alice-example-design'`))[0]!.frontmatter;
      expect((await fm()).aliases).toEqual(['Alice Example']);
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.page, undone.restored.length]).toEqual(['aliases_removed', 9]);
      expect((await fm()).aliases).toBeUndefined();
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example-design' AND deleted_at IS NULL`)).toHaveLength(1);
    });

    test('merge into an operator_curated owner page and undo keep its tier, body, structured timeline and tag sources, and file no lowering', async () => {
      await buildChatBrain();
      await seedOwnerPage();
      const before = await ownerPageState();
      expect(before.tier).toBe('operator_curated');
      const opts = { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), into: OWNER_PAGE, aliases: ['Alice Example'] };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      expect(preview.plan!.blocked).toBeNull();
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      expect([done.page, done.moved.length]).toEqual(['aliases_added', 9]);
      const merged = await ownerPageState();
      expect(merged).toEqual({ ...before, frontmatter: { ...before.frontmatter, aliases: ['A. E.', 'Alice Example'] } });
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.page, undone.restored.length]).toEqual(['aliases_removed', 9]);
      expect(await ownerPageState()).toEqual(before);
    });

    test('hold: a shared name moves only by --facts, never to a page that answers for it; reject hides with a name-free database decision', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const held = await quiet(() => recordPeopleVerdict(ctx(), SRC, id, 'mixed_name'));
      expect([held.store, held.git_export]).toEqual(['database', 'never']);
      const whole = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect(whole.plan!.blocked?.reason).toBe('held_needs_facts');
      const mine = (await listCandidates(engine, SRC)).candidates.find(c => c.key === 'alice-example')!.facts.slice(0, 4).map(f => f.id);
      const adopting = await promote(ctx(), { sourceId: SRC, candidate: id, facts: mine, dryRun: true });
      expect(adopting.plan!.blocked?.reason).toBe('target_adopts_held_key');
      const opts = { sourceId: SRC, candidate: id, facts: mine, slug: 'people/alice-example-designer', name: 'Alice Example Designer' };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      expect(preview.plan!.blocked).toBeNull();
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      expect(done.moved).toEqual(mine);
      expect((await facts(`entity_slug = 'alice-example'`))).toHaveLength(5);

      const carol = candidateId(SRC, 'first-name/carol');
      const rejected = await quiet(() => recordPeopleVerdict(ctx(), SRC, carol, 'not_a_page'));
      expect(rejected.store).toBe('database');
      const row = (await engine.executeRaw<{ members: unknown; group_id: string; git_export: string | null }>(
        'SELECT members, group_id, git_export FROM entity_identity_reviews WHERE decision_id = $1', [rejected.decision_id]))[0]!;
      expect([row.members, row.group_id, row.git_export]).toEqual([[{ source_id: SRC, slug: `~people/${carol}` }], 'people:not_a_page', 'never']);
      const list = await listCandidates(engine, SRC);
      expect(list.candidates.map(c => c.key)).not.toContain('first-name/carol');
      expect(list.diagnostics.rejected).toBe(1);
    });

    test('a purge of a moved fact invalidates the receipt and clears its plan; undo then refuses', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      const victim = done.moved[0]!;
      await engine.transaction(async tx => {
        await tx.executeRaw('DELETE FROM facts WHERE id = $1', [victim]);
        expect(await sweepPeopleStores(tx, SRC, { factIds: [victim] })).toEqual({ people_promotion_receipts: 1, people_candidate_labels: 0 });
      });
      const receipt = (await readReceipt(engine, done.receipt_id!))!;
      expect([receipt.state, receipt.plan, receipt.invalidated_reason, receipt.target_slug]).toEqual(['invalidated', {}, 'purged', `~purged/${done.receipt_id}`]);
      await expect(undoPromote(ctx(), done.receipt_id!)).rejects.toMatchObject({ code: 'people_undo_refused', reason: 'purged' });
    });

    test('a purge of a fact a merge moved invalidates the receipt and leaves the existing page alone', async () => {
      await buildChatBrain();
      await engine.putPage('people/alice-example-design', { type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '',
        frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      const opts = { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), into: 'people/alice-example-design' };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      await engine.transaction(async tx => {
        await tx.executeRaw('DELETE FROM facts WHERE id = $1', [done.moved[0]]);
        await sweepPeopleStores(tx, SRC, { factIds: [done.moved[0]!] });
      });
      expect((await readReceipt(engine, done.receipt_id!))!.state).toBe('invalidated');
      await expect(undoPromote(ctx(), done.receipt_id!)).rejects.toMatchObject({ code: 'people_undo_refused', reason: 'purged' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example-design' AND deleted_at IS NULL`)).toHaveLength(1);
    });

    test('undo releases a pending create receipt, and the candidate promotes again to its default slug', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      expect((await readReceipt(engine, done.receipt_id!))!.page_revision).not.toBeNull();
      await engine.executeRaw(`UPDATE people_promotion_receipts SET state = 'pending', step = 'moves', page_revision = NULL WHERE id = $1`, [done.receipt_id]);
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.status, undone.restored.length, undone.page]).toEqual(['undone', 9, 'deleted']);
      const again = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect([again.plan!.blocked, again.target]).toEqual([null, 'people/alice-example']);
      const redone = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: again.digest }));
      expect([redone.status, redone.page, redone.moved.length]).toEqual(['promoted', 'created', 9]);
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example' AND deleted_at IS NULL`)).toHaveLength(1);
    });

    test('undo keeps a created page edited after the promote, and refuses while another command holds the receipt', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      await engine.executeRaw(`UPDATE people_promotion_receipts SET lease_until = now() + interval '1 hour', lease_holder = 'other' WHERE id = $1`, [done.receipt_id]);
      await expect(undoPromote(ctx(), done.receipt_id!)).rejects.toMatchObject({ code: 'people_promote_busy' });
      await engine.executeRaw('UPDATE people_promotion_receipts SET lease_until = NULL, lease_holder = NULL WHERE id = $1', [done.receipt_id]);
      await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Met at the design meetup.', timeline: '',
        frontmatter: { visibility: 'private', promoted_from_candidate: id } }, { sourceId: SRC });
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.restored.length, undone.page]).toEqual([9, 'kept_changed']);
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example' AND deleted_at IS NULL`)).toHaveLength(1);
    });

    test('a deleted page at the target blocks the dry run unless it is the empty tombstone an undo of this candidate left', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: '', timeline: '', frontmatter: {} }, { sourceId: SRC });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'people/alice-example'`);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true })).plan!.blocked?.reason).toBe('target_exists');
    });

    test('a page the owner edited after an undo kept it, then deleted, is never overwritten by a new promote', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Met at the design meetup.', timeline: '',
        frontmatter: { visibility: 'private', promoted_from_candidate: id } }, { sourceId: SRC });
      expect((await quiet(() => undoPromote(ctx(), done.receipt_id!))).page).toBe('kept_changed');
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'people/alice-example'`);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true })).plan!.blocked?.reason).toBe('target_exists');
    });

    test('a resume after the owner edited the created page records no revision, so undo keeps the edit', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      await engine.executeRaw(`UPDATE people_promotion_receipts SET state = 'pending', step = 'page', page_revision = NULL WHERE id = $1`, [done.receipt_id]);
      await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Met at the design meetup.', timeline: '',
        frontmatter: { visibility: 'private', promoted_from_candidate: id } }, { sourceId: SRC });
      const resumed = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      expect([resumed.status, resumed.resumed]).toEqual(['promoted', true]);
      expect((await readReceipt(engine, done.receipt_id!))!.page_revision).toBeNull();
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.restored.length, undone.page]).toEqual([9, 'kept_changed']);
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example' AND deleted_at IS NULL`)).toHaveLength(1);
    });

    test('an alias must appear in a fact the promote moves, not only in a row left out by --facts', async () => {
      await buildChatBrain();
      await engine.putPage('people/alice-example-design', { type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '',
        frontmatter: { visibility: 'private' } }, { sourceId: SRC });
      const alice = (await listCandidates(engine, SRC)).candidates.find(c => c.key === 'alice-example')!;
      const early = alice.facts.filter(f => !f.fact.includes('Pixel')).slice(0, 4).map(f => f.id);
      const opts = { sourceId: SRC, candidate: alice.candidate_id, into: 'people/alice-example-design', aliases: ['Pixel'] };
      expect((await promote(ctx(), { ...opts, facts: early, dryRun: true })).plan!.blocked?.reason).toBe('alias_without_evidence');
      expect((await promote(ctx(), { ...opts, dryRun: true })).plan!.blocked).toBeNull();
    });

    test('a credential that reads private pages in the source refuses the promote, even with a private-facts grant', async () => {
      await buildChatBrain();
      await engine.executeRaw(`INSERT INTO access_tokens (name, token_hash, private_pages, private_facts) VALUES ('reader-example', 'hash-example', 'granted_sources', 'granted_sources')`);
      const preview = await promote(ctx(), { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), dryRun: true });
      expect(preview.plan!.blocked?.reason).toBe('readers_widen');
    });

    test('a world fact from a private conversation never puts a name on a page that is not private', async () => {
      await buildChatBrain('world');
      await engine.putPage('people/alice-example-design', { type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '', frontmatter: {} }, { sourceId: SRC });
      const opts = { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), into: 'people/alice-example-design', aliases: ['Alice Example'] };
      expect((await promote(ctx(), { ...opts, dryRun: true })).plan!.blocked).toBeNull();
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { ...opts, dryRun: true })).plan!.blocked?.reason).toBe('readers_widen');
    });

    test('facts from a deleted conversation are neither counted nor listed', async () => {
      await buildChatBrain();
      expect((await listCandidates(engine, SRC)).candidates.find(c => c.key === 'alice-example')!.facts).toHaveLength(9);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'conversations/2026-03-12/chat-d'`, [SRC]);
      const alice = (await listCandidates(engine, SRC)).candidates.find(c => c.key === 'alice-example')!;
      expect([alice.facts.length, alice.conversations.length]).toEqual([6, 3]);
    });

    test('undo keeps a created page that a later merge moved other facts onto', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      const sister = { sourceId: SRC, candidate: candidateId(SRC, 'relationship/sister'), into: 'people/alice-example' };
      const merge = await promote(ctx(), { ...sister, dryRun: true });
      expect(merge.plan!.blocked).toBeNull();
      expect((await quiet(() => promote(ctx(), { ...sister, expect: merge.digest }))).moved).toHaveLength(5);
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.restored.length, undone.page]).toEqual([9, 'kept_in_use']);
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example' AND deleted_at IS NULL`)).toHaveLength(1);
      expect(await facts(`entity_slug = 'people/alice-example' AND expired_at IS NULL`)).toHaveLength(5);
    });

    test('a re-extracted conversation keeps the rows a promote linked', async () => {
      await buildChatBrain();
      const opts = { sourceId: SRC, candidate: candidateId(SRC, 'relationship/sister'), slug: 'people/erin-example', name: 'Erin Example' };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      const chat = CHATS[0]!;
      await quiet(() => runExtractConversationFactsCore(engine, { sourceId: SRC, slugs: [chat.slug], sleepMs: 0, overrideDisabled: true, workers: 1, force: true,
        extractor: async () => chat.facts.map(f => ({ ...f })) }));
      const live = await facts(`fact = 'My sister moved to Porto.' AND expired_at IS NULL`);
      expect(live).toHaveLength(1);
      expect([live[0]!.entity_slug, live[0]!.context?.includes(`entity promoted from candidate ${opts.candidate}`)]).toEqual(['people/erin-example', true]);
      expect((await listCandidates(engine, SRC)).candidates.map(c => c.key)).not.toContain('relationship/sister');
    });

    test('a second promote of a candidate with an unsettled receipt is busy', async () => {
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      await engine.executeRaw(`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, step, plan)
        VALUES ('0000000000000001', $1, '', $2, 'ffffffffffffffff', 'create', 'people/alice-example-other', 'pending', 'page', '{}'::jsonb)`, [SRC, id]);
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest })).rejects.toMatchObject({ code: 'people_promote_busy' });
    });

    test('a non-owner database role reads no row of either people table, even with a grant', async () => {
      if (backend !== 'postgres') return;
      await buildChatBrain();
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }));
      await engine.executeRaw(`INSERT INTO people_candidate_labels (source_id, candidate_id, evidence_hash, label, model, fact_ids) VALUES ($1, $2, 'h', 'person', 'test:stub', '{1}')`, [SRC, id]);
      const role = `people_probe_${Date.now()}`;
      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      try {
        await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
        const as = (sql: string) => engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return tx.executeRaw(sql); });
        await expect(as('SELECT * FROM people_promotion_receipts')).rejects.toThrow(/permission denied/);
        await expect(as('SELECT * FROM people_candidate_labels')).rejects.toThrow(/permission denied/);
        await engine.executeRaw(`GRANT SELECT ON people_promotion_receipts, people_candidate_labels TO ${role}`);
        expect(await as('SELECT * FROM people_promotion_receipts')).toEqual([]);
        expect(await as('SELECT * FROM people_candidate_labels')).toEqual([]);
        expect(await engine.executeRaw('SELECT 1 FROM people_promotion_receipts')).toHaveLength(1);
      } finally {
        await engine.executeRaw(`REVOKE ALL ON people_promotion_receipts, people_candidate_labels FROM ${role}`);
        await engine.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${role}`);
        await engine.executeRaw(`DROP ROLE ${role}`);
      }
    });

    test('only the trusted local owner runs it', async () => {
      expect(() => assertPeopleOwner({ remote: true }, {})).toThrow(expect.objectContaining({ code: 'people_owner_only' }));
      expect(() => assertPeopleOwner({ remote: false, viaSubagent: true }, {})).toThrow(expect.objectContaining({ code: 'people_owner_only' }));
      expect(() => assertPeopleOwner({ remote: false, accessIdentity: [{}] }, {})).toThrow(expect.objectContaining({ code: 'people_owner_only' }));
      expect(() => assertPeopleOwner({ remote: false }, {})).not.toThrow();
      await expect(promote({ ...ctx(), remote: true } as OperationContext, { sourceId: SRC, candidate: 'x', dryRun: true })).rejects.toMatchObject({ code: 'people_owner_only' });
    });
  });
}

describe('managed brain with a repository', () => {
  test('promote publishes the page database-only and moves rows through one receipted request; reject and undo commit nothing to git', async () => {
    await managedBrain(async ({ engine: db, ctx: managed, root }) => {
      engine = db;
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(managed, { sourceId: SRC, candidate: id, dryRun: true });
      const done = await quiet(() => promote(managed, { sourceId: SRC, candidate: id, expect: preview.digest }));
      expect([done.status, done.moved.length]).toEqual(['promoted', 9]);
      const requests = await db.executeRaw<{ state: string }>(`SELECT state FROM persistence_requests WHERE intent->>'kind' = 'managed_maintenance_people_move'`);
      expect(requests.map(r => r.state)).toEqual(['committed']);
      expect((await facts('entity_slug = \'people/alice-example\'')).length).toBe(9);
      expect(await identityHome(db)).not.toBeNull();
      const verdict = await quiet(() => recordPeopleVerdict(managed, SRC, candidateId(SRC, 'first-name/carol'), 'not_a_page'));
      expect([verdict.store, verdict.git_export]).toEqual(['database', 'never']);
      const undone = await quiet(() => undoPromote(managed, done.receipt_id!));
      expect([undone.restored.length, undone.page]).toEqual([9, 'deleted']);
      expect((await reconcileDecisions(db)).written).toBe(0);
      await settleManagedGitEffects(db);
      expect(existsSync(join(root, 'people', 'alice-example.md'))).toBe(false);
      expect(existsSync(join(root, '.gbrain', 'identity'))).toBe(false);
      const log = spawnSync('git', ['-C', root, 'log', '--all', '-p', '--format=%s'], { encoding: 'utf8' });
      expect(log.status).toBe(0);
      const history = log.stdout;
      expect(history).not.toMatch(/alice|carol|sister/i);
    }, { setup: async ({ engine: db, root }) => {
      for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'test'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
        spawnSync('git', ['-C', root, ...args]);
      }
      engine = db;
      await buildChatBrain();
    } });
  }, 180_000);

  test('merge into an operator_curated owner page and undo publish through the maintenance door: tier, body, timeline and tags kept, nothing in git', async () => {
    await managedBrain(async ({ engine: db, ctx: managed, root }) => {
      engine = db;
      // A managed publication renders tags as the add-only union of its canonical file (import-file.ts, prepared imports), so
      // this arm compares tag names; the repo-less and Postgres arms above pin tag_source itself.
      const state = async () => { const s = await ownerPageState(); return { ...s, tags: s.tags.map(t => (t as { tag: string }).tag) }; };
      const before = await state();
      expect(before.tier).toBe('operator_curated');
      const opts = { sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), into: OWNER_PAGE, aliases: ['Alice Example'] };
      const preview = await promote(managed, { ...opts, dryRun: true });
      expect(preview.plan!.blocked).toBeNull();
      const done = await quiet(() => promote(managed, { ...opts, expect: preview.digest }));
      expect([done.page, done.moved.length]).toEqual(['aliases_added', 9]);
      expect(await state()).toEqual({ ...before, frontmatter: { ...before.frontmatter, aliases: ['A. E.', 'Alice Example'] } });
      const undone = await quiet(() => undoPromote(managed, done.receipt_id!));
      expect([undone.page, undone.restored.length]).toEqual(['aliases_removed', 9]);
      expect(await state()).toEqual(before);
      const kinds = await db.executeRaw<{ kind: string; state: string }>(`SELECT intent->>'kind' AS kind, state FROM persistence_requests WHERE intent->>'kind' = 'managed_maintenance_page' ORDER BY created_at`);
      expect(kinds).toEqual([{ kind: 'managed_maintenance_page', state: 'committed' }, { kind: 'managed_maintenance_page', state: 'committed' }]);
      await settleManagedGitEffects(db);
      expect(existsSync(join(root, 'people', 'alice-example-design.md'))).toBe(false);
      const log = spawnSync('git', ['-C', root, 'log', '--all', '-p', '--format=%s'], { encoding: 'utf8' });
      expect(log.status).toBe(0);
      expect(log.stdout).not.toMatch(/alice/i);
    }, { setup: async ({ engine: db, root }) => {
      for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'test'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
        spawnSync('git', ['-C', root, ...args]);
      }
      engine = db;
      await buildChatBrain();
      await seedOwnerPage();
    } });
  }, 180_000);
});

describe('brain without managed persistence whose owner page has a file in a checkout', () => {
  const FILE = '---\ntype: person\ntitle: Alice Example (design)\naliases:\n  - A. E.\ntags: [vip]\n---\n# Alice\nLeads design at Acme Example.\n';
  /** World facts and a page that is not private, so the alias write takes the file branch: the page's file sits in the source's checkout. */
  async function checkoutBrain(fn: (path: string) => Promise<void>) {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-people-checkout-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine: db, close } = await isolatedSharedSkillsEngine();
        engine = db;
        try {
          await buildChatBrain('world');
          const checkout = join(home, 'checkout'), path = join(checkout, OWNER_PAGE + '.md');
          mkdirSync(join(checkout, 'people'), { recursive: true });
          writeFileSync(path, FILE);
          await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [checkout, SRC]);
          expect((await importFromContent(engine, OWNER_PAGE, FILE, { noEmbed: true, sourceId: SRC })).status).toBe('imported');
          await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () => withTrustBackfill(tx, () =>
            tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated', source_path = $3 WHERE source_id = $1 AND slug = $2", [SRC, OWNER_PAGE, OWNER_PAGE + '.md'])), TEST_WRITE_ATTRIBUTION));
          await fn(path);
        } finally { _resetWriteThroughCacheForTest(); await disposePersistenceConsumer(engine); await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  const opts = () => ({ sourceId: SRC, candidate: candidateId(SRC, 'alice-example'), into: OWNER_PAGE, aliases: ['Alice Example'] });

  test('merge and undo rewrite the page file with the aliases and keep the tier, body and tag sources', () => checkoutBrain(async (path) => {
    const before = await ownerPageState();
    expect(before.tier).toBe('operator_curated');
    const preview = await promote(ctx(), { ...opts(), dryRun: true });
    expect(preview.plan!.blocked).toBeNull();
    const done = await quiet(() => promote(ctx(), { ...opts(), expect: preview.digest }));
    expect([done.page, done.moved.length]).toEqual(['aliases_added', 9]);
    expect(await ownerPageState()).toEqual({ ...before, frontmatter: { ...before.frontmatter, aliases: ['A. E.', 'Alice Example'] } });
    expect(readFileSync(path, 'utf8')).toMatch(/- Alice Example/);
    const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
    expect([undone.page, undone.restored.length]).toEqual(['aliases_removed', 9]);
    expect(await ownerPageState()).toEqual(before);
    const file = readFileSync(path, 'utf8');
    expect(file).not.toMatch(/Alice Example\n/);
    expect(file).toMatch(/- A\. E\./);
  }), 180_000);

  test('undo of a page made private since the promote removes the alias in the database only and leaves the file alone', () => checkoutBrain(async (path) => {
    const preview = await promote(ctx(), { ...opts(), dryRun: true });
    const done = await quiet(() => promote(ctx(), { ...opts(), expect: preview.digest }));
    const merged = readFileSync(path, 'utf8');
    expect(merged).toMatch(/- Alice Example/);
    await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () => withTrustBackfill(tx, async () => {
      await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = $2`, [SRC, OWNER_PAGE]);
      await tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = $1 AND slug = $2", [SRC, OWNER_PAGE]);
    }), TEST_WRITE_ATTRIBUTION));
    expect((await ownerPageState()).tier).toBe('operator_curated');
    const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
    expect(undone.page).toBe('aliases_removed');
    expect(readFileSync(path, 'utf8')).toBe(merged);
    const state = await ownerPageState();
    expect([state.tier, state.frontmatter.aliases, state.frontmatter.visibility, state.lowerings]).toEqual(['operator_curated', ['A. E.'], 'private', []]);
  }), 180_000);

  test('a page file edited by hand after the preview refuses preview_changed, and neither the file nor the page changes', () => checkoutBrain(async (path) => {
    const before = await ownerPageState();
    const preview = await promote(ctx(), { ...opts(), dryRun: true });
    const edited = FILE.replace('Leads design', 'Leads design, edited by hand,');
    writeFileSync(path, edited);
    await expect(quiet(() => promote(ctx(), { ...opts(), expect: preview.digest }))).rejects.toMatchObject({ code: 'preview_changed' });
    expect(readFileSync(path, 'utf8')).toBe(edited);
    expect(await ownerPageState()).toEqual(before);
  }), 180_000);
});
