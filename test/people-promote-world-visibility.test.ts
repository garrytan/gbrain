/**
 * GST-6447 (Refs #10842, Gap 2): explicit --visibility world on same-source gbrain people promote.
 *
 * Protects:
 * - Default (omitted or --visibility private) stays private, DB-only, and keeps world_to_private exclusion;
 * - Opt-in --visibility world succeeds only in create mode on a proven personal brain (not shared, not unknown,
 *   not unproven, < 2 enabled members, non-owner-only, non-guest source) when every selected fact is already world
 *   and on non-private conversations;
 * - Negative coverage: mixed facts (movable or ineligible private rows), all-private facts, private/restricted
 *   conversation pages, shared/multi-member/unproven/unknown brains, owner-only and guest sources, --visibility with --into;
 * - Anti-widening preview/apply and resume TOCTOU: digest binds visibility; audience, member count, source flags,
 *   fact visibility/revision, conversation privacy, and created-page visibility re-verified before page write and moves;
 * - Managed git-backed brain keeps private promotes DB-only and writes/undoes world promotes cleanly;
 * - CLI validation and owner-only guard remain intact.
 * Seams: injected extractor; PGLite, Postgres through testBackends(), and managedBrain().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { candidateId, listCandidates } from '../src/core/people/candidates.ts';
import { worldCreateEligibilityBlock } from '../src/core/people/plan.ts';
import { promote, readReceipt, undoPromote } from '../src/core/people/promote.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { runPeople } from '../src/commands/people.ts';
import { BRAIN_AUDIENCE_KEY } from '../src/core/facts/writeback-audience.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

let engine: BrainEngine;
const SRC = 'default';

const fact = (text: string, entity: string | null): ExtractedFact =>
  ({ fact: text, kind: 'fact', entity_slug: entity, confidence: 0.9, source: 'test', notability: 'high' }) as ExtractedFact;

const CHATS: Array<{ slug: string; date: string; facts: ExtractedFact[] }> = [
  { slug: 'conversations/2026-03-01/chat-a', date: '2026-03-01', facts: [
    fact('Alice Example joined Acme Example as head of design.', 'Alice Example'),
    fact('Alice Example prefers morning meetings.', 'Alice Example'),
    fact('My sister moved to Porto.', null),
  ] },
  { slug: 'conversations/2026-03-04/chat-b', date: '2026-03-04', facts: [
    fact('Alice Example is hiring two designers.', 'Alice Example'),
    fact('Alice Example lives near the river.', 'Alice Example'),
    fact('My sister started a bakery.', null),
  ] },
  { slug: 'conversations/2026-03-08/chat-c', date: '2026-03-08', facts: [
    fact('Alice Example runs on Sundays.', 'Alice Example'),
    fact('Alice Example recommended a book on typography.', 'Alice Example'),
    fact('My sister adopted a dog.', null),
  ] },
  { slug: 'conversations/2026-03-12/chat-d', date: '2026-03-12', facts: [
    fact('Alice Example is planning a trip to Kyoto.', 'Alice Example'),
    fact('Alice Example likes green tea.', 'Alice Example'),
    fact('Alice Example has a cat named Pixel.', 'Alice Example'),
    fact('My sister visits in April.', null),
    fact('My sister hates flying.', null),
  ] },
];

async function buildChatBrain(visibility: 'private' | 'world' = 'world') {
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.setConfig('facts.default_visibility', visibility);
  await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
  for (const chat of CHATS) {
    await engine.putPage(chat.slug, {
      type: 'conversation' as never,
      title: `Conversation ${chat.date}`,
      timeline: '',
      frontmatter: { date: chat.date },
      effective_date: new Date(chat.date),
      effective_date_source: 'date',
      compiled_truth: chat.facts.map((f, i) => `**user** (${chat.date} 9:0${i} AM): ${f.fact}`).join('\n'),
    }, { sourceId: SRC });
    await disposePersistenceConsumer(engine);
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, {
        sourceId: SRC,
        slugs: [chat.slug],
        sleepMs: 0,
        overrideDisabled: true,
        workers: 1,
        extractor: async () => chat.facts.map(f => ({ ...f })),
      });
    } finally { spy.mockRestore(); }
  }
}

const ctx = (eng: BrainEngine = engine): OperationContext => ({
  engine: eng,
  config: { engine: eng.kind },
  remote: false,
  dryRun: false,
  sourceId: SRC,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}) as unknown as OperationContext;

const quiet = async <T>(fn: () => Promise<T>) => {
  const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try { return await fn(); } finally { spy.mockRestore(); }
};

const facts = (where: string) => engine.executeRaw<{ id: number; fact: string; entity_slug: string | null; context: string | null; visibility: string }>(
  `SELECT id, fact, entity_slug, context, visibility FROM facts WHERE source_id = '${SRC}' AND source LIKE 'cli:extract-conversation-facts%' AND fact NOT LIKE 'EXTRACTION_%' AND ${where} ORDER BY id`);

async function seedMcpClient(name: string, member: string | null) {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
  if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  for (let i = 0; i < 5; i++) {
    await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, latency_ms, status) VALUES ($1, 'search', 5, 'success')`, [name]);
  }
}

for (const backend of testBackends()) {
  describe(`people promote --visibility world (${backend})`, () => {
    let pglite: PGLiteEngine | undefined;
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
    }, 120_000);

    afterAll(async () => { await template?.dispose(); await pglite?.disconnect(); });

    beforeEach(async () => {
      if (backend === 'postgres') {
        const cloned = await template!.clone();
        engine = cloned.engine;
        close = cloned.close;
      } else {
        await resetPgliteState(pglite!);
        engine = pglite!;
      }
    });

    afterEach(async () => {
      await disposePersistenceConsumer(engine).catch(() => {});
      if (close) { await close(); close = undefined; }
    });

    test('default stays private and blocks world facts; explicit --visibility world promotes and undoes cleanly on a personal brain', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // Default (omitted) and explicit --visibility private stay blocked on world facts.
      const defPreview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect(defPreview.status).toBe('blocked');
      expect(defPreview.plan!.target_private).toBe(true);
      expect(defPreview.plan!.blocked?.reason).toBe('no_movable_rows');
      expect(defPreview.plan!.blocked?.suggestion).toContain('--visibility world');

      const privPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', dryRun: true });
      expect(privPreview.digest).toBe(defPreview.digest);
      expect(privPreview.plan!.blocked?.reason).toBe('no_movable_rows');

      // Explicit --visibility world succeeds on a personal brain when all selected facts are world.
      const worldPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(worldPreview.status).toBe('would_promote');
      expect(worldPreview.plan!.blocked).toBeNull();
      expect(worldPreview.plan!.target_private).toBe(false);
      expect(worldPreview.plan!.moves).toHaveLength(9);
      expect(worldPreview.plan!.ineligible).toEqual([]);
      expect(worldPreview.digest).not.toBe(defPreview.digest);

      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: worldPreview.digest }));
      expect([done.status, done.page, done.moved.length]).toEqual(['promoted', 'created', 9]);

      const [page] = await engine.executeRaw<{ frontmatter: Record<string, unknown>; database_only_reason: string | null }>(
        `SELECT frontmatter, database_only_reason FROM pages WHERE source_id = $1 AND slug = 'people/alice-example' AND deleted_at IS NULL`, [SRC]);
      expect(page!.frontmatter.visibility).toBe('world');
      expect(page!.frontmatter.promoted_from_candidate).toBe(id);
      expect(page!.database_only_reason).not.toBe('private_derived');

      const moved = await facts(`entity_slug = 'people/alice-example'`);
      expect(moved).toHaveLength(9);
      expect(moved.every(f => f.visibility === 'world')).toBe(true);

      // Undo reverses the world promote cleanly.
      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.status, undone.restored.length, undone.page]).toEqual(['undone', 9, 'deleted']);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);

      // Re-promoting over the undone tombstone with --visibility world works, and if visibility is later flipped to private
      // (with page_revision cleared so asCreated decides), undo keeps the edited page instead of deleting it.
      const rePreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const reDone = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: rePreview.digest }));
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'people/alice-example'`, [SRC]);
      await engine.patchPeoplePromotionReceipt(reDone.receipt_id!, { page_revision: null });
      const keptUndo = await quiet(() => undoPromote(ctx(), reDone.receipt_id!));
      expect([keptUndo.status, keptUndo.restored.length, keptUndo.page]).toEqual(['undone', 9, 'kept_changed']);
    });

    test('undeclared fresh personal brain (no shared evidence, < 2 members) also allows --visibility world', async () => {
      await buildChatBrain('world');
      await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
      const id = candidateId(SRC, 'relationship/sister');
      const opts = { sourceId: SRC, candidate: id, slug: 'people/dana-example', name: 'Dana Example', visibility: 'world' as const };
      const preview = await promote(ctx(), { ...opts, dryRun: true });
      expect([preview.status, preview.plan!.blocked, preview.plan!.target_private, preview.plan!.moves.length])
        .toEqual(['would_promote', null, false, 5]);
      const done = await quiet(() => promote(ctx(), { ...opts, expect: preview.digest }));
      expect([done.status, done.moved.length]).toEqual(['promoted', 5]);
    });

    test('refuses --visibility world when facts are all-private, mixed, or include a private non-user-attributed fact; allows --facts narrowed to world only', async () => {
      await buildChatBrain('private');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // All-private candidate refuses.
      const allPriv = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(allPriv.status).toBe('blocked');
      expect(allPriv.plan!.blocked?.reason).toBe('world_requires_world_facts');
      expect(allPriv.plan!.moves).toEqual([]);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: allPriv.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });

      // Mixed candidate (8 world + 1 private) refuses when selecting whole candidate.
      const allAlice = await facts(`entity_slug = 'alice-example'`);
      const worldIds = allAlice.slice(0, 8).map(f => Number(f.id));
      const privId = Number(allAlice[8]!.id);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, worldIds]), TEST_WRITE_ATTRIBUTION));

      const mixed = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(mixed.plan!.blocked?.reason).toBe('world_requires_world_facts');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: mixed.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });

      // Even if the private row is not user-attributed (ineligible, not in moves), selecting it still refuses --visibility world.
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET attributed_to = 'assistant' WHERE source_id = $1 AND id = $2`, [SRC, privId]), TEST_WRITE_ATTRIBUTION));
      const mixedIneligible = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(mixedIneligible.plan!.blocked?.reason).toBe('world_requires_world_facts');

      // Explicitly passing --facts including the private id still refuses.
      const mixedPicked = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: [...worldIds.slice(0, 3), privId], dryRun: true });
      expect(mixedPicked.plan!.blocked?.reason).toBe('world_requires_world_facts');

      // Narrowing --facts to ONLY world facts succeeds and never moves the private fact.
      const worldOnly = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: worldIds, dryRun: true });
      expect([worldOnly.status, worldOnly.plan!.blocked, worldOnly.plan!.moves.length]).toEqual(['would_promote', null, 8]);
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: worldIds, expect: worldOnly.digest }));
      expect(done.moved).toEqual(worldIds);
      const [stillPriv] = await engine.executeRaw<{ entity_slug: string | null; visibility: string }>(
        `SELECT entity_slug, visibility FROM facts WHERE source_id = $1 AND id = $2`, [SRC, privId]);
      expect(stillPriv).toEqual({ entity_slug: 'alice-example', visibility: 'private' });
    });

    test('refuses --visibility world when a selected world fact sits on a private or restricted conversation page', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      const privConv = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(privConv.plan!.blocked?.reason).toBe('world_requires_world_facts');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: privConv.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter - 'visibility' || '{"readable_by":["alice-example"]}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      const readersConv = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(readersConv.plan!.blocked?.reason).toBe('world_requires_world_facts');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: readersConv.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
    });

    test('owner-only lineage on world facts or conversations refuses --visibility world while an unrelated imessage source does not', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // Add an unrelated imessage (owner-only) source and a page inside it: default facts with no lineage from it stay allowed.
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('imsg', 'iMessage', '{"kind":"imessage"}'::jsonb)`);
      await engine.putPage('messages/imsg-1', {
        type: 'conversation' as never, title: 'iMessage Thread', compiled_truth: 'Private message', timeline: '', frontmatter: {},
      }, { sourceId: 'imsg' });
      const [imsgPage] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'imsg' AND slug = 'messages/imsg-1'`);
      const unrelatedPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect([unrelatedPreview.status, unrelatedPreview.plan!.blocked]).toEqual(['would_promote', null]);

      // Link one of Alice's world facts in default via derivation_inputs to the imessage page: preview, apply, and pending resume all refuse.
      const aliceFacts = await facts(`entity_slug = 'alice-example'`);
      await engine.transaction(tx => recordDerivationInputs(tx, { table: 'facts', id: Number(aliceFacts[0]!.id), sourceId: SRC },
        [{ table: 'pages', id: Number(imsgPage!.id) }]));
      const taintedPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(taintedPreview.plan!.blocked?.reason).toBe('world_requires_world_facts');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: unrelatedPreview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });

      // Pending world receipt created before taint is also refused on resume before creating any page.
      const p = unrelatedPreview.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '00000000000000bb', source_id: SRC, source_incarnation: p.source_incarnation, candidate_id: id,
        digest: p.digest, mode: 'create', target_slug: p.target, plan: {
          candidate_id: p.candidate_id, key: p.key, held: p.held, mode: p.mode, target: p.target, target_revision: p.target_revision,
          target_private: p.target_private, title: p.title, type: p.type, aliases: p.aliases, moves: p.moves, ineligible: p.ineligible,
        } as unknown as Record<string, unknown>,
      });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
    });

    test('an undone private tombstone cannot be reused by a world create at the same slug', async () => {
      await buildChatBrain('private');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');
      const privPrev = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const privDone = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: privPrev.digest }));
      const privUndone = await quiet(() => undoPromote(ctx(), privDone.receipt_id!));
      expect(privUndone.page).toBe('deleted');

      // Flip Alice's facts to world and try to promote --visibility world at the same slug: must not reuse the private tombstone.
      const aliceIds = (await facts(`entity_slug = 'alice-example'`)).map(f => Number(f.id));
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, aliceIds]), TEST_WRITE_ATTRIBUTION));
      const crossVis = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(crossVis.plan!.blocked?.reason).toBe('target_exists');
    });

    test('remote and subagent callers are still refused with people_owner_only even with --visibility world', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');
      await expect(promote({ ...ctx(), remote: true } as OperationContext, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true }))
        .rejects.toMatchObject({ code: 'people_owner_only' });
      await expect(promote({ ...ctx(), viaSubagent: true } as OperationContext, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true }))
        .rejects.toMatchObject({ code: 'people_owner_only' });
    });

    test('refuses --visibility world on non-personal brains: declared shared, heuristic shared, multi-member, unproven/unknown audience, owner-only and guest sources', async () => {
      await buildChatBrain('world');
      const id = candidateId(SRC, 'alice-example');

      // 1. Declared brain.audience = shared
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      // 2. Undeclared brain.audience with 3 unbound MCP clients (heuristic shared)
      await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
      await seedMcpClient('client-a', null);
      await seedMcpClient('client-b', null);
      await seedMcpClient('client-c', null);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw('DELETE FROM mcp_request_log');
      await engine.executeRaw('DELETE FROM access_tokens');

      // 3. >= 2 enabled members refuses even when brain.audience = 'personal' and 0 MCP logs
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw('DELETE FROM access_members');

      // 4. Unproven personal fallback (client-usage read fails) fails closed
      await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
      const failingUsage = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[]) => sql.includes('mcp_request_log')
              ? Promise.reject(new Error('usage unreadable')) : target.executeRaw(sql, params as never);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await promote(ctx(failingUsage), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      // 5. Unknown audience (getConfig fails) fails closed
      const failingCfg = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'getConfig') {
            return (key: string) => key === BRAIN_AUDIENCE_KEY
              ? Promise.reject(new Error('config unreadable')) : target.getConfig(key);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await promote(ctx(failingCfg), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      // 5b. Unreadable access_members table fails closed
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const failingMembers = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[]) => sql.includes('access_members')
              ? Promise.reject(new Error('members unreadable')) : target.executeRaw(sql, params as never);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await promote(ctx(failingMembers), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      // 6. Owner-only source refuses --visibility world
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"owner_only":true}'::jsonb WHERE id = $1`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw(`UPDATE sources SET config = config - 'owner_only' WHERE id = $1`, [SRC]);

      // 7. Guest source refuses --visibility world
      await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"guest":"true"}'::jsonb WHERE id = $1`, [SRC]);
      const guestBlocked = (await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked!;
      expect(guestBlocked.reason).toBe('world_requires_personal_brain');
      // All-world selection should not suggest retrying private (which would only hit world_to_private).
      expect(guestBlocked.suggestion).not.toContain('Omit --visibility world to create a private page');
      await engine.executeRaw(`UPDATE sources SET config = config - 'guest' WHERE id = $1`, [SRC]);

      // 8. Archived source and missing source refuse --visibility world (readSourceRow checks archived directly)
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = $1`, [SRC]);
      expect((await worldCreateEligibilityBlock(engine, 'missing-source-example'))?.reason).toBe('world_requires_personal_brain');

      // Confirm nothing was ever written by any refused attempt.
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM people_promotion_receipts')).toEqual([]);
    });

    test('CLI runPeople prints create world page on --visibility world --dry-run and rejects invalid --visibility or --visibility with --into', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      const out: string[] = [];
      const err: string[] = [];
      const codes: Array<number | undefined> = [];
      const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
      const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(' ')); });
      const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { codes.push(code); throw new Error(`EXIT:${code}`); }) as never);
      try {
        await runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'world', '--dry-run']);
        expect(out.join('\n')).toContain('create world page people/alice-example');
        expect(out.join('\n')).toContain('To apply, run the same command with --expect');

        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'public', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('Invalid --visibility');

        err.length = 0;
        codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'bogus', '--visibility', 'private', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('Invalid --visibility');

        err.length = 0;
        codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'world', '--visibility', 'private', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('Conflicting --visibility');

        err.length = 0;
        codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--into', 'people/alice-example', '--visibility', 'world', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('omit --visibility');
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
        stderrSpy.mockRestore();
        exitSpy.mockRestore();
      }
    });

    test('refuses --visibility combined with --into', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.putPage('people/alice-example-design', {
        type: 'person' as never,
        title: 'Alice Example (design)',
        compiled_truth: '# Alice',
        timeline: '',
        frontmatter: {},
      }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');
      const w = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'world', dryRun: true });
      expect(w.plan!.blocked?.reason).toBe('visibility_with_into');
      const p = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'private', dryRun: true });
      expect(p.plan!.blocked?.reason).toBe('visibility_with_into');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'world', expect: w.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'visibility_with_into' });
    });

    test('preview/apply cannot widen on stale digest or changed eligibility (audience, members, fact visibility, conversation privacy, new private fact)', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(preview.plan!.blocked).toBeNull();

      // 1. Passing --visibility world digest without --visibility world (or with --visibility private) cannot apply.
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });

      // 2. Flipping brain.audience to shared after preview refuses apply.
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');

      // 3. Adding a second enabled member after preview refuses apply.
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await engine.executeRaw('DELETE FROM access_members');

      // 4. Flipping one selected fact from world to private after preview refuses apply.
      const targetFactId = preview.plan!.moves[0]!.id;
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = $1 AND id = $2`, [SRC, targetFactId]), TEST_WRITE_ATTRIBUTION));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = $2`, [SRC, targetFactId]), TEST_WRITE_ATTRIBUTION));

      // 5. Flipping a conversation page to private after preview refuses apply.
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-01/chat-a'`, [SRC]);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE source_id = $1 AND slug = 'conversations/2026-03-01/chat-a'`, [SRC]);

      // 6. A new private fact added to the candidate after preview refuses apply.
      await engine.setConfig('facts.default_visibility', 'private');
      await engine.putPage('conversations/2026-03-14/chat-e', {
        type: 'conversation' as never, title: 'Conversation 2026-03-14', timeline: '',
        frontmatter: { date: '2026-03-14' }, effective_date: new Date('2026-03-14'), effective_date_source: 'date',
        compiled_truth: '**user** (2026-03-14 9:00 AM): Alice Example keeps a private journal.\n**user** (2026-03-14 9:01 AM): Alice Example writes in it every evening.',
      }, { sourceId: SRC });
      await disposePersistenceConsumer(engine);
      await quiet(() => runExtractConversationFactsCore(engine, {
        sourceId: SRC, slugs: ['conversations/2026-03-14/chat-e'], sleepMs: 0, overrideDisabled: true, workers: 1,
        extractor: async () => [fact('Alice Example keeps a private journal.', 'Alice Example')],
      }));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });

      // Nothing was written during any of the refused applies.
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM people_promotion_receipts')).toEqual([]);
    });

    test('pending world receipt resume re-verifies eligibility (audience, fact visibility, conversation privacy, created-page visibility, contradictory --visibility)', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');
      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const p = preview.plan!;
      const storedPlan = {
        candidate_id: p.candidate_id, key: p.key, held: p.held, mode: p.mode, target: p.target, target_revision: p.target_revision,
        target_private: p.target_private, title: p.title, type: p.type, aliases: p.aliases, moves: p.moves, ineligible: p.ineligible,
      };
      const receiptId = '00000000000000aa';
      await engine.insertPeoplePromotionReceipt({
        id: receiptId, source_id: SRC, source_incarnation: p.source_incarnation, candidate_id: id,
        digest: p.digest, mode: 'create', target_slug: p.target, plan: storedPlan as unknown as Record<string, unknown>,
      });

      // 1. Contradictory --visibility private with a pending world receipt digest must NOT silently resume the world receipt.
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);

      // 2. Audience flipped to shared while receipt is pending at step='page': resume refuses before creating page.
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');

      // 3. Conversation flipped to private while receipt is pending at step='page': resume refuses before creating page.
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-01/chat-a'`, [SRC]);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE source_id = $1 AND slug = 'conversations/2026-03-01/chat-a'`, [SRC]);

      // 4. Fact flipped to private while receipt is pending at step='page': resume refuses before creating page;
      // flipping it back still bumps last_written_at, so revision drift refuses preview_changed before creating any page.
      const firstId = p.moves[0]!.id;
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = $1 AND id = $2`, [SRC, firstId]), TEST_WRITE_ATTRIBUTION));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = $2`, [SRC, firstId]), TEST_WRITE_ATTRIBUTION));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE slug = 'people/alice-example'`)).toEqual([]);

      // 5. Simulate receipt paused at step='moves' after creating the page, then page flipped to visibility='private': resume refuses with preview_changed.
      await engine.putPage(p.target, {
        type: 'person' as never, title: p.title, compiled_truth: '', timeline: '',
        frontmatter: { visibility: 'private', promoted_from_candidate: id },
      }, { sourceId: SRC });
      await engine.patchPeoplePromotionReceipt(receiptId, { step: 'moves' });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
    });
  });
}

describe('managed git-backed brain: world promote writes through and undoes cleanly while private stays DB-only', () => {
  test('--visibility world writes people/<slug>.md on a personal brain and undo removes it; shared brain refuses without touching git', async () => {
    await managedBrain(async ({ engine: db, ctx: managed, root }) => {
      engine = db;
      const id = candidateId(SRC, 'alice-example');

      // Refused on shared managed brain: writes nothing to DB or git.
      await db.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      const blocked = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(blocked.plan!.blocked?.reason).toBe('world_requires_personal_brain');
      await expect(promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: blocked.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await settleManagedGitEffects(db);
      expect(existsSync(join(root, 'people', 'alice-example.md'))).toBe(false);

      // Allowed on personal managed brain with all-world facts: creates world page, moves facts, undo deletes it.
      await db.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const preview = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect([preview.status, preview.plan!.blocked, preview.plan!.target_private]).toEqual(['would_promote', null, false]);
      const done = await quiet(() => promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }));
      expect([done.status, done.page, done.moved.length]).toEqual(['promoted', 'created', 9]);
      await settleManagedGitEffects(db);
      const mdPath = join(root, 'people', 'alice-example.md');
      expect(existsSync(mdPath)).toBe(true);
      expect(readFileSync(mdPath, 'utf8')).toContain('visibility: world');
      expect((await facts(`entity_slug = 'people/alice-example'`)).length).toBe(9);

      const undone = await quiet(() => undoPromote(managed, done.receipt_id!));
      expect([undone.status, undone.restored.length, undone.page]).toEqual(['undone', 9, 'deleted']);
      await settleManagedGitEffects(db);
      expect(existsSync(mdPath)).toBe(false);
    }, {
      setup: async ({ engine: db, root }) => {
        for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'test'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
          spawnSync('git', ['-C', root, ...args]);
        }
        engine = db;
        await buildChatBrain('world');
      },
    });
  }, 180_000);
});
