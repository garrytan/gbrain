/**
 * GST-6447 (Refs #10842, Gap 2; Supersedes #11491): explicit --visibility world on same-source gbrain people promote.
 *
 * Protects:
 * - Default (omitted or --visibility private) stays private, DB-only, and keeps world_to_private exclusion;
 * - Opt-in --visibility world succeeds only in create mode on a proven personal brain (classifyBrainAudience personal
 *   without unproven, brainServes !== 'several', < 2 enabled members, active non-owner-only non-guest source) when every
 *   selected fact is already world and comes from live, non-private, non-restricted, non-owner-only conversations;
 * - Canonical shared privacy-lineage checks (derivationPrivateLineageSql + ownerOnly + missing-page/folder/pending rules
 *   + factIds) enforced uniformly across BOTH create:world AND --into <world-page>;
 * - Fail-closed pending-receipt resume (visibility_with_into, create-only --visibility, absent target_private, opts.config);
 * - Unified post-page create:world rollback wrapping BOTH verifyBefore and runMoves (slot_conflict, supersession_crosses,
 *   preview_changed, dropped private+expired/deleted rows; never write_pending) restoring BOTH DB and managed Git HEAD;
 * - Full state-matrix resume coverage (create:world x resume, into:private x resume, into:world x resume) and both
 *   directions of cross-visibility tombstone isolation;
 * - CLI validation and owner-only guard (remote: true, viaSubagent: true).
 * Seams: injected extractor; PGLite, real Postgres 16 via testBackends(), and managedBrain().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { opError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { candidateId } from '../src/core/people/candidates.ts';
import { recordPeopleVerdict } from '../src/core/people/decisions.ts';
import { applyMoves, PEOPLE_MOVE_ANCHOR, PEOPLE_MOVE_INTENT } from '../src/core/people/moves.ts';
import { worldCreateEligibilityBlock } from '../src/core/people/plan.ts';
import { promote, readReceipt, undoPromote } from '../src/core/people/promote.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent } from '../src/core/persistence/prepared-maintenance.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { runPeople } from '../src/commands/people.ts';
import { BRAIN_AUDIENCE_KEY } from '../src/core/facts/writeback-audience.ts';
import { SERVES_KEY } from '../src/core/access/serves.ts';
import { ensurePolicyState } from '../src/core/access/policy.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { HONOR_ALIASES_KEY, __resetPrivateVisibilityCacheForTests, readHonorAliases } from '../src/core/search/private-visibility.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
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

const ctx = (eng: BrainEngine = engine, config?: Record<string, unknown>): OperationContext => ({
  engine: eng,
  config: config ?? { engine: eng.kind },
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

const livePageCount = async (eng: BrainEngine, slug: string) =>
  (await eng.executeRaw(`SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [SRC, slug])).length;

const gitHeadHasFile = async (root: string, relPath: string): Promise<boolean> => {
  try { await gitAsync(root, 'cat-file', '-e', `HEAD:${relPath}`); return true; } catch { return false; }
};

const gitHeadFileText = (root: string, relPath: string): Promise<string> =>
  gitAsync(root, 'show', `HEAD:${relPath}`);

async function seedMcpClient(name: string, member: string | null) {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
  if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  for (let i = 0; i < 5; i++) {
    await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, latency_ms, status) VALUES ($1, 'search', 5, 'success')`, [name]);
  }
}

/** Wraps an engine so a one-shot hook runs right after the world page settles to step='moves' (before post-page verifyBefore/runMoves). */
function withPostPageHook(eng: BrainEngine, hook: () => Promise<void>): BrainEngine {
  let fired = false;
  return new Proxy(eng, {
    get(target, prop) {
      if (prop === 'patchPeoplePromotionReceipt') {
        return async (id: string, patch: Record<string, unknown>) => {
          const res = await target.patchPeoplePromotionReceipt(id, patch as never);
          if (!fired && patch.step === 'moves') {
            fired = true;
            await hook();
          }
          return res;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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
      __resetPrivateVisibilityCacheForTests();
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

      const defPreview = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      expect(defPreview.status).toBe('blocked');
      expect(defPreview.plan!.target_private).toBe(true);
      expect(defPreview.plan!.blocked?.reason).toBe('no_movable_rows');
      expect(defPreview.plan!.blocked?.suggestion).toContain('--visibility world');

      const privPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', dryRun: true });
      expect(privPreview.digest).toBe(defPreview.digest);
      expect(privPreview.plan!.blocked?.reason).toBe('no_movable_rows');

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

      const undone = await quiet(() => undoPromote(ctx(), done.receipt_id!));
      expect([undone.status, undone.restored.length, undone.page]).toEqual(['undone', 9, 'deleted']);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);

      // Re-promoting over the undone world tombstone works; flipping visibility to private makes undo keep the edited page.
      const rePreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const reDone = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: rePreview.digest }));
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'people/alice-example'`, [SRC]);
      await engine.patchPeoplePromotionReceipt(reDone.receipt_id!, { page_revision: null });
      const keptUndo = await quiet(() => undoPromote(ctx(), reDone.receipt_id!));
      expect([keptUndo.status, keptUndo.restored.length, keptUndo.page]).toEqual(['undone', 9, 'kept_changed']);
    });

    test('undeclared fresh personal brain (no shared evidence, < 2 members, not serving several) allows --visibility world', async () => {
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

    test('Reproducer 1: access.serves=several refuses --visibility world even with explicit brain.audience=personal, <2 members, and <3 clients; unreadable brainServes fails closed', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      const previewBefore = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(previewBefore.plan!.blocked).toBeNull();

      // Explicit access.serves = 'several' with 0 enabled members and 0 MCP clients must refuse preview, apply, and resume.
      await engine.setConfig(SERVES_KEY, 'several');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: previewBefore.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });

      // Also with 1 enabled member (<2) and explicit brain.audience='personal'.
      await addMember(engine, 'alice-example');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      // Pending create:world receipt also refuses resume when access.serves='several'.
      const p = previewBefore.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000011', source_id: SRC, source_incarnation: p.source_incarnation, candidate_id: id,
        digest: p.digest, mode: 'create', target_slug: p.target, plan: {
          candidate_id: p.candidate_id, key: p.key, held: p.held, mode: p.mode, target: p.target, target_revision: p.target_revision,
          target_private: p.target_private, title: p.title, type: p.type, aliases: p.aliases, moves: p.moves, ineligible: p.ineligible,
        } as unknown as Record<string, unknown>,
      });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: p.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);

      // Unreadable access.serves config fails closed.
      await engine.unsetConfig(SERVES_KEY);
      const failingServes = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'getConfig') {
            return (key: string) => key === SERVES_KEY ? Promise.reject(new Error('serves unreadable')) : target.getConfig(key);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await promote(ctx(failingServes), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
    });

    test('Reproducer 2: pending-receipt resume refuses --visibility with --into, create-only --visibility on into receipts, and missing target_private fail-closed', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.putPage('people/alice-example-design', {
        type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');

      // Seed a pending into:world receipt.
      const intoPreview = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', aliases: ['Alice Example'], dryRun: true });
      expect(intoPreview.plan!.blocked).toBeNull();
      expect(intoPreview.plan!.target_private).toBe(false);
      const ip = intoPreview.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000021', source_id: SRC, source_incarnation: ip.source_incarnation, candidate_id: id,
        digest: ip.digest, mode: 'into', target_slug: ip.target, plan: {
          candidate_id: ip.candidate_id, key: ip.key, held: ip.held, mode: ip.mode, target: ip.target, target_revision: ip.target_revision,
          target_private: ip.target_private, title: ip.title, type: ip.type, aliases: ip.aliases, moves: ip.moves, ineligible: ip.ineligible,
        } as unknown as Record<string, unknown>,
      });

      // 2a. --visibility world --into <slug> --expect <pending-into-digest> MUST refuse visibility_with_into (never resume!).
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'world', expect: ip.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'visibility_with_into' });
      expect(await facts(`entity_slug = 'people/alice-example-design'`)).toEqual([]);
      expect((await readReceipt(engine, '0000000000000021'))!.state).toBe('pending');

      // 2b. --visibility world --expect <pending-into-digest> (omitting --into) MUST NOT resume an into receipt.
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: ip.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await facts(`entity_slug = 'people/alice-example-design'`)).toEqual([]);
      expect((await readReceipt(engine, '0000000000000021'))!.state).toBe('pending');

      // Clean up into receipt and seed a malformed/legacy pending create receipt missing target_private in plan.
      await engine.executeRaw(`DELETE FROM people_promotion_receipts WHERE id = '0000000000000021'`);
      const createPreview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const cp = createPreview.plan!;
      const planWithoutTargetPrivate: Record<string, unknown> = {
        candidate_id: cp.candidate_id, key: cp.key, held: cp.held, mode: cp.mode, target: cp.target, target_revision: cp.target_revision,
        title: cp.title, type: cp.type, aliases: cp.aliases, moves: cp.moves, ineligible: cp.ineligible,
      };
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000022', source_id: SRC, source_incarnation: cp.source_incarnation, candidate_id: id,
        digest: cp.digest, mode: 'create', target_slug: cp.target, plan: planWithoutTargetPrivate,
      });

      // 2c. Missing target_private fails closed whether caller passes --visibility world, --visibility private, or omits --visibility.
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: cp.digest })).rejects.toThrow();
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', expect: cp.digest })).rejects.toThrow();
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: cp.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
    });

    test('Reproducer 3: declared_from private/restricted lineage, privacy aliases, and missing conversation pages refuse BOTH create:world AND --into world pages', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.putPage('people/alice-example-design', {
        type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');
      const intoOpts = { sourceId: SRC, candidate: id, into: 'people/alice-example-design', aliases: ['Alice Example'] };

      // Baseline: clean world conversation pages pass both create:world and --into world.
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked).toBeNull();
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked).toBeNull();

      // 3a. derived_from pointing to a visibility: private page (string with .md suffix and array form).
      await engine.putPage('notes/secret-memo', {
        type: 'note' as never, title: 'Secret Memo', compiled_truth: 'Private details', timeline: '', frontmatter: { visibility: 'private' },
      }, { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"derived_from":"notes/secret-memo.md"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // 3b. derived_from array pointing to a readable_by-restricted page (gbrain_access_origin_restricted).
      await engine.putPage('notes/team-only', {
        type: 'note' as never, title: 'Team Only', compiled_truth: 'Restricted details', timeline: '', frontmatter: { readable_by: ['alice-example'] },
      }, { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"derived_from":["notes/team-only"]}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // 3c. derived_from pointing to a folder-rule-restricted page (gbrain_access_origin_restricted).
      await ensurePolicyState(engine, SRC);
      await engine.executeRaw(
        `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'secret-folder', 'restricted/', ARRAY['member:alice-example'], 1)`, [SRC]);
      await engine.putPage('restricted/brief', {
        type: 'note' as never, title: 'Restricted Brief', compiled_truth: 'Folder restricted', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"derived_from":"restricted/brief"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // Clear derived_from and test privacy alias even with explicit visibility: world and honor_aliases: false.
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'derived_from' WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await readHonorAliases(engine);
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"world","access":"confidential"}'::jsonb WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'visibility' - 'access' WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      await engine.unsetConfig(HONOR_ALIASES_KEY);
      await readHonorAliases(engine);

      // 3d. Missing conversation page row under a folder rule AND under pending coverage AND with no folder rule: all fail closed!
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // Also verify missing conversation page under a folder rule / pending coverage specifically marks it private/restricted.
      await engine.executeRaw(
        `INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, 'conversations/2026-03-04/', 'pending', 1)`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
    });

    test('Reproducer 4: owner-only lineage on facts, owner_only_marks, and conversation pages refuses BOTH create:world AND --into world pages; unreadable config.version fails closed', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.putPage('people/alice-example-design', {
        type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');
      const intoOpts = { sourceId: SRC, candidate: id, into: 'people/alice-example-design', aliases: ['Alice Example'] };

      // Unrelated imessage source without lineage must NOT falsely block create:world or --into world.
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('imsg', 'iMessage', '{"kind":"imessage"}'::jsonb)`);
      await engine.putPage('messages/imsg-1', {
        type: 'conversation' as never, title: 'iMessage Thread', compiled_truth: 'Private message', timeline: '', frontmatter: {},
      }, { sourceId: 'imsg' });
      const [imsgPage] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'imsg' AND slug = 'messages/imsg-1'`);
      const unrelatedCreate = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const unrelatedInto = await promote(ctx(), { ...intoOpts, dryRun: true });
      expect([unrelatedCreate.plan!.blocked, unrelatedInto.plan!.blocked]).toEqual([null, null]);

      // 4a. Unreadable config.version on a fresh engine handle without cached schemaVersionSeen fails closed when an owner-only source exists.
      const uncachedVersionFail = new Proxy(engine, {
        get(target, prop) {
          if (typeof prop === 'symbol') return undefined;
          if (prop === 'getConfig') {
            return (key: string) => key === 'version' ? Promise.reject(new Error('version unreadable')) : target.getConfig(key);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await promote(ctx(uncachedVersionFail), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(uncachedVersionFail), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // 4b. Taint a world fact via derivation_inputs from imessage: BOTH create:world AND --into world must refuse (preview, apply, resume).
      const aliceFacts = await facts(`entity_slug = 'alice-example'`);
      const taintedFactId = Number(aliceFacts[0]!.id);
      await engine.transaction(tx => recordDerivationInputs(tx, { table: 'facts', id: taintedFactId, sourceId: SRC },
        [{ table: 'pages', id: Number(imsgPage!.id) }]));

      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');
      await expect(promote(ctx(), { ...intoOpts, expect: unrelatedInto.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'readers_widen' });

      // Pending into:world receipt created before taint must also refuse on resume without writing aliases.
      const ip = unrelatedInto.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000041', source_id: SRC, source_incarnation: ip.source_incarnation, candidate_id: id,
        digest: ip.digest, mode: 'into', target_slug: ip.target, plan: {
          candidate_id: ip.candidate_id, key: ip.key, held: ip.held, mode: ip.mode, target: ip.target, target_revision: ip.target_revision,
          target_private: ip.target_private, title: ip.title, type: ip.type, aliases: ip.aliases, moves: ip.moves, ineligible: ip.ineligible,
        } as unknown as Record<string, unknown>,
      });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: ip.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'readers_widen' });
      const [intoPage] = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(
        `SELECT frontmatter FROM pages WHERE source_id = $1 AND slug = 'people/alice-example-design'`, [SRC]);
      expect(intoPage!.frontmatter.aliases).toBeUndefined();
      await engine.executeRaw(`DELETE FROM people_promotion_receipts WHERE id = '0000000000000041'`);

      // 4c. Removing the imessage source triggers owner_only_marks: marked fact MUST still refuse BOTH create:world AND --into world!
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'imsg'`);
      const marks = await engine.executeRaw<{ row_id: string }>(`SELECT row_id FROM owner_only_marks WHERE row_table = 'facts' AND row_id = $1`, [String(taintedFactId)]);
      expect(marks.length).toBeGreaterThan(0);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');

      // 4d. Conversation PAGE carrying owner-only derivation_inputs also refuses BOTH create:world AND --into world.
      await engine.executeRaw(`DELETE FROM owner_only_marks`);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('imsg2', 'iMessage 2', '{"kind":"imessage"}'::jsonb)`);
      await engine.putPage('messages/imsg-2', {
        type: 'conversation' as never, title: 'iMessage Thread 2', compiled_truth: 'Private 2', timeline: '', frontmatter: {},
      }, { sourceId: 'imsg2' });
      const [imsgPage2] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'imsg2' AND slug = 'messages/imsg-2'`);
      const [chatPage] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'conversations/2026-03-01/chat-a'`, [SRC]);
      await engine.transaction(tx => recordDerivationInputs(tx, { table: 'pages', id: Number(chatPage!.id), sourceId: SRC },
        [{ table: 'pages', id: Number(imsgPage2!.id) }]));
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');
      expect((await promote(ctx(), { ...intoOpts, dryRun: true })).plan!.blocked?.reason)
        .toBe('readers_widen');
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
    });

    test('Reproducer 5: unified post-page create:world rollback cleans up DB on verifyBefore, slot_conflict, supersession_crosses, preview_changed, and private+expired/deleted rows (never write_pending)', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // 5a. Post-page verifyBefore refusal (access.serves flipped to 'several' right after publishPage) rolls back created world page.
      const p1 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const engServes = withPostPageHook(engine, async () => { await engine.setConfig(SERVES_KEY, 'several'); });
      await expect(quiet(() => promote(ctx(engServes), { sourceId: SRC, candidate: id, visibility: 'world', expect: p1.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
      const [r1] = await engine.executeRaw<{ state: string }>(`SELECT state FROM people_promotion_receipts WHERE digest = $1 ORDER BY created_at DESC LIMIT 1`, [p1.digest]);
      expect(r1!.state).toBe('undone');
      await engine.unsetConfig(SERVES_KEY);

      // 5b. Post-page runMoves slot_conflict (two moving rows — one name_key, one mention — collide on ontology slot) rolls back created world page.
      const aliceRows = await facts(`entity_slug = 'alice-example'`);
      const sameConvRows = await engine.executeRaw<{ id: number; source_markdown_slug: string }>(
        `SELECT id, source_markdown_slug FROM facts WHERE source_id = $1 AND entity_slug = 'alice-example' AND source_markdown_slug = 'conversations/2026-03-01/chat-a' ORDER BY id`, [SRC]);
      expect(sameConvRows.length).toBeGreaterThanOrEqual(2);
      const slotIds = [Number(sameConvRows[0]!.id), Number(sameConvRows[1]!.id)];
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE facts SET entity_slug = NULL WHERE source_id = $1 AND id = $2`, [SRC, slotIds[1]!]);
        await tx.executeRaw(`UPDATE facts SET dimension = 'role', value_hash = 'same-slot-hash', valid_from = '2026-03-01T00:00:00Z' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, slotIds]);
      }, TEST_WRITE_ATTRIBUTION));
      const p2 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      await expect(quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: p2.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'slot_conflict' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE facts SET dimension = NULL, value_hash = NULL, valid_from = NULL WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, slotIds]);
        await tx.executeRaw(`UPDATE facts SET entity_slug = 'alice-example' WHERE source_id = $1 AND id = $2`, [SRC, slotIds[1]!]);
      }, TEST_WRITE_ATTRIBUTION));

      // 5b-ii. Post-page runMoves slot_conflict against a PRE-EXISTING fact on entity_slug='people/alice-example' STILL rolls back the newly created world page!
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE facts SET dimension = 'role', value_hash = 'preexisting-slot', valid_from = '2026-03-01T00:00:00Z' WHERE source_id = $1 AND id = $2`, [SRC, slotIds[0]!]);
        await tx.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, source, visibility, dimension, value_hash, valid_from)
           VALUES ($1, 'people/alice-example', 'Preexisting slot holder', 'conversations/2026-03-01/chat-a', 'test:seed', 'world', 'role', 'preexisting-slot', '2026-03-01T00:00:00Z')`, [SRC]);
      }, TEST_WRITE_ATTRIBUTION));
      const p2b = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      await expect(quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: p2b.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'slot_conflict' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`DELETE FROM facts WHERE source_id = $1 AND source = 'test:seed'`, [SRC]);
        await tx.executeRaw(`UPDATE facts SET dimension = NULL, value_hash = NULL, valid_from = NULL WHERE source_id = $1 AND id = $2`, [SRC, slotIds[0]!]);
      }, TEST_WRITE_ATTRIBUTION));

      // 5c. Post-page runMoves supersession_crosses rolls back created world page.
      const keepId = Number(aliceRows[0]!.id);
      const stayId = Number(aliceRows[1]!.id);
      const picked = aliceRows.filter(f => Number(f.id) !== stayId).map(f => Number(f.id));
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET superseded_by = $2 WHERE source_id = $1 AND id = $3`, [SRC, stayId, keepId]), TEST_WRITE_ATTRIBUTION));
      const p3 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: picked, dryRun: true });
      await expect(quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: picked, expect: p3.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'supersession_crosses' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET superseded_by = NULL WHERE source_id = $1 AND id = $2`, [SRC, keepId]), TEST_WRITE_ATTRIBUTION));

      // 5d. Post-page runMoves preview_changed (fact edited right after publishPage) rolls back created world page.
      const p4 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const editId = p4.plan!.moves[0]!.id;
      const engEdit = withPostPageHook(engine, async () => {
        await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
          tx.executeRaw(`UPDATE facts SET fact = 'Alice Example changed claim mid-promote.' WHERE source_id = $1 AND id = $2`, [SRC, editId]), TEST_WRITE_ATTRIBUTION));
      });
      await expect(quiet(() => promote(ctx(engEdit), { sourceId: SRC, candidate: id, visibility: 'world', expect: p4.digest })))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);

      // 5e. Post-page private + expired INELIGIBLE row dropped by readCandidateFacts STILL triggers world_requires_world_facts and rolls back!
      const ineligId = Number(aliceRows[8]!.id);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET attributed_to = 'assistant' WHERE source_id = $1 AND id = $2`, [SRC, ineligId]), TEST_WRITE_ATTRIBUTION));
      const p5 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(p5.plan!.ineligible.some(i => i.id === ineligId)).toBe(true);
      const engPrivExpired = withPostPageHook(engine, async () => {
        await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
          tx.executeRaw(`UPDATE facts SET visibility = 'private', expired_at = now() WHERE source_id = $1 AND id = $2`, [SRC, ineligId]), TEST_WRITE_ATTRIBUTION));
      });
      await expect(quiet(() => promote(ctx(engPrivExpired), { sourceId: SRC, candidate: id, visibility: 'world', expect: p5.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
      // Restore the ineligible row to live world for next sub-case.
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world', expired_at = NULL, attributed_to = 'user' WHERE source_id = $1 AND id = $2`, [SRC, ineligId]), TEST_WRITE_ATTRIBUTION));

      // 5f. Negative rollback guard: write_pending during runMoves MUST NOT roll back the created world page or undo the receipt!
      const p6 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      let afterPageSettled = false;
      let threwPending = false;
      const engPending = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'patchPeoplePromotionReceipt') {
            return async (rid: string, patch: Record<string, unknown>) => {
              // Managed path (runMoves records move_request_id before submitDatabaseMaintenanceIntent).
              if (patch.move_request_id && afterPageSettled && !threwPending) {
                expect(await livePageCount(target, 'people/alice-example')).toBe(1);
                threwPending = true;
                throw opError('write_pending', 'Queued write still pending.', 'Wait and retry.');
              }
              const res = await target.patchPeoplePromotionReceipt(rid, patch as never);
              if (patch.step === 'moves') afterPageSettled = true;
              return res;
            };
          }
          if (prop === 'transaction') {
            return async (fn: (tx: BrainEngine) => Promise<unknown>) => {
              // Unmanaged path: intercept inside applyMoves (not maintenanceAttribution/readLocalWriter which swallows errors).
              if (afterPageSettled && !threwPending) {
                return target.transaction(async (tx: BrainEngine) => {
                  const wrappedTx = new Proxy(tx, {
                    get(txTarget, txProp) {
                      if (txProp === 'executeRaw') {
                        return async (sql: string, params?: unknown[]) => {
                          if (!threwPending && sql.includes('FROM facts') && sql.includes('FOR UPDATE')) {
                            threwPending = true;
                            throw opError('write_pending', 'Queued write still pending.', 'Wait and retry.');
                          }
                          return txTarget.executeRaw(sql, params);
                        };
                      }
                      const tv = Reflect.get(txTarget, txProp);
                      return typeof tv === 'function' ? tv.bind(txTarget) : tv;
                    },
                  });
                  return fn(wrappedTx);
                });
              }
              return target.transaction(fn as never);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(quiet(() => promote(ctx(engPending), { sourceId: SRC, candidate: id, visibility: 'world', expect: p6.digest })))
        .rejects.toMatchObject({ code: 'write_pending' });
      expect(threwPending).toBe(true);
      expect(await livePageCount(engine, 'people/alice-example')).toBe(1);
      const [pendingRec] = await engine.executeRaw<{ state: string; step: string }>(`SELECT state, step FROM people_promotion_receipts WHERE digest = $1 ORDER BY created_at DESC LIMIT 1`, [p6.digest]);
      expect([pendingRec!.state, pendingRec!.step]).toEqual(['pending', 'moves']);
      const resumedP6 = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: p6.digest }));
      expect([resumedP6.status, resumedP6.resumed, resumedP6.moved.length]).toEqual(['promoted', true, 9]);
    });

    test('State-matrix resume cells: create:world x resume, into:private x resume, into:world x resume, and opts.config forwarding', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // 1. create:world x resume from step='page' AND from step='moves' (page created, moves pending) AND opts.config forwarding.
      const wPrev = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const wp = wPrev.plan!;
      const storedWorld = {
        candidate_id: wp.candidate_id, key: wp.key, held: wp.held, mode: wp.mode, target: wp.target, target_revision: wp.target_revision,
        target_private: wp.target_private, title: wp.title, type: wp.type, aliases: wp.aliases, moves: wp.moves, ineligible: wp.ineligible,
      };
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000051', source_id: SRC, source_incarnation: wp.source_incarnation, candidate_id: id,
        digest: wp.digest, mode: 'create', target_slug: wp.target, plan: storedWorld as unknown as Record<string, unknown>,
      });

      // opts.config = { brain: { audience: 'shared' } } overrides ctx.config on BOTH planPromote AND pending resume when DB audience is unset!
      await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
      const personalCtx = ctx(engine, { engine: engine.kind, brain: { audience: 'personal' } });
      const sharedCfg = { engine: engine.kind, brain: { audience: 'shared' } } as never;
      expect((await promote(personalCtx, { sourceId: SRC, candidate: id, visibility: 'world', config: sharedCfg, dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await expect(promote(personalCtx, { sourceId: SRC, candidate: id, visibility: 'world', config: sharedCfg, expect: wp.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });

      // Conversely, opts.config = { brain: { audience: 'personal' } } succeeds on resume even when ctx.config has 'shared'.
      const sharedCtx = ctx(engine, { engine: engine.kind, brain: { audience: 'shared' } });
      const personalCfg = { engine: engine.kind, brain: { audience: 'personal' } } as never;
      const wResumed = await quiet(() => promote(sharedCtx, { sourceId: SRC, candidate: id, visibility: 'world', config: personalCfg, expect: wp.digest }));
      expect([wResumed.status, wResumed.resumed, wResumed.page, wResumed.moved.length]).toEqual(['promoted', true, 'created', 9]);
      const wSnap = await engine.readPageSnapshot('people/alice-example', { sourceId: SRC });
      expect(wSnap!.page.deleted_at).toBeNull();
      expect(wSnap!.page.frontmatter).toMatchObject({ visibility: 'world', promoted_from_candidate: id });
      expect((await facts(`entity_slug = 'people/alice-example'`)).length).toBe(9);
      expect(await readReceipt(engine, '0000000000000051')).toMatchObject({ state: 'committed', step: 'done' });

      // Simulate crash after moves committed, before settle('committed'): resuming from step='moves' finishes cleanly and keeps DB rows intact!
      await engine.executeRaw(`UPDATE people_promotion_receipts SET state = 'pending', step = 'moves' WHERE id = '0000000000000051'`);
      const wResumedAfterMoves = await quiet(() => promote(sharedCtx, { sourceId: SRC, candidate: id, visibility: 'world', config: personalCfg, expect: wp.digest }));
      expect([wResumedAfterMoves.status, wResumedAfterMoves.resumed, wResumedAfterMoves.moved.length]).toEqual(['promoted', true, 9]);
      expect(await readReceipt(engine, '0000000000000051')).toMatchObject({ state: 'committed', step: 'done' });
      expect((await facts(`entity_slug = 'people/alice-example'`)).length).toBe(9);

      // Undo so Alice's facts return for into:world x resume test.
      await quiet(() => undoPromote(ctx(), '0000000000000051'));
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');

      // 2. into:world x resume (from step='page' AND from step='moves' with aliases already added).
      await engine.putPage('people/alice-example-world', {
        type: 'person' as never, title: 'Alice Example World', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const iwPrev = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-world', aliases: ['Alice Example'], dryRun: true });
      const iwp = iwPrev.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000052', source_id: SRC, source_incarnation: iwp.source_incarnation, candidate_id: id,
        digest: iwp.digest, mode: 'into', target_slug: iwp.target, plan: {
          candidate_id: iwp.candidate_id, key: iwp.key, held: iwp.held, mode: iwp.mode, target: iwp.target, target_revision: iwp.target_revision,
          target_private: iwp.target_private, title: iwp.title, type: iwp.type, aliases: iwp.aliases, moves: iwp.moves, ineligible: iwp.ineligible,
        } as unknown as Record<string, unknown>,
      });
      const iwResumed = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-world', expect: iwp.digest }));
      expect([iwResumed.status, iwResumed.resumed, iwResumed.page, iwResumed.moved.length]).toEqual(['promoted', true, 'aliases_added', 9]);
      const iwSnap = await engine.readPageSnapshot('people/alice-example-world', { sourceId: SRC });
      expect(iwSnap!.page.deleted_at).toBeNull();
      expect(iwSnap!.page.frontmatter?.aliases).toEqual(['Alice Example']);
      expect((await facts(`entity_slug = 'people/alice-example-world'`)).length).toBe(9);
      expect(await readReceipt(engine, '0000000000000052')).toMatchObject({ state: 'committed', step: 'done' });
      // Also verify into:world resume from step='moves' (aliases already present on page, moves pending).
      await engine.executeRaw(`UPDATE people_promotion_receipts SET state = 'pending', step = 'moves' WHERE id = '0000000000000052'`);
      const iwResumedMoves = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-world', expect: iwp.digest }));
      expect([iwResumedMoves.status, iwResumedMoves.resumed, iwResumedMoves.page, iwResumedMoves.moved.length]).toEqual(['promoted', true, 'aliases_added', 9]);
      expect(await readReceipt(engine, '0000000000000052')).toMatchObject({ state: 'committed', step: 'done' });
      expect((await facts(`entity_slug = 'people/alice-example-world'`)).length).toBe(9);

      // 3. into:private x resume on sister candidate flipped to private facts.
      const sisterFacts = await facts(`fact LIKE 'My sister%'`);
      const sisterIds = sisterFacts.map(f => Number(f.id));
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, sisterIds]), TEST_WRITE_ATTRIBUTION));
      await engine.putPage('people/dana-private', {
        type: 'person' as never, title: 'Dana Private', compiled_truth: '# Dana', timeline: '', frontmatter: { visibility: 'private' },
      }, { sourceId: SRC });
      const sisterId = candidateId(SRC, 'relationship/sister');
      const ipPrev = await promote(ctx(), { sourceId: SRC, candidate: sisterId, into: 'people/dana-private', dryRun: true });
      const ipp = ipPrev.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000053', source_id: SRC, source_incarnation: ipp.source_incarnation, candidate_id: sisterId,
        digest: ipp.digest, mode: 'into', target_slug: ipp.target, plan: {
          candidate_id: ipp.candidate_id, key: ipp.key, held: ipp.held, mode: ipp.mode, target: ipp.target, target_revision: ipp.target_revision,
          target_private: ipp.target_private, title: ipp.title, type: ipp.type, aliases: ipp.aliases, moves: ipp.moves, ineligible: ipp.ineligible,
        } as unknown as Record<string, unknown>,
      });
      const ipResumed = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: sisterId, into: 'people/dana-private', expect: ipp.digest }));
      expect([ipResumed.status, ipResumed.resumed, ipResumed.moved.length]).toEqual(['promoted', true, 5]);
      const ipSnap = await engine.readPageSnapshot('people/dana-private', { sourceId: SRC });
      expect(ipSnap!.page.deleted_at).toBeNull();
      expect(ipSnap!.page.frontmatter?.visibility).toBe('private');
      expect((await facts(`entity_slug = 'people/dana-private'`)).length).toBe(5);
      expect(await readReceipt(engine, '0000000000000053')).toMatchObject({ state: 'committed', step: 'done' });
    });

    test('refuses --visibility world when facts are all-private, mixed, or include a private non-user-attributed fact; allows --facts narrowed to world only', async () => {
      await buildChatBrain('private');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      const allPriv = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(allPriv.status).toBe('blocked');
      expect(allPriv.plan!.blocked?.reason).toBe('world_requires_world_facts');
      expect(allPriv.plan!.moves).toEqual([]);
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: allPriv.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_world_facts' });

      const allAlice = await facts(`entity_slug = 'alice-example'`);
      const worldIds = allAlice.slice(0, 8).map(f => Number(f.id));
      const privId = Number(allAlice[8]!.id);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, worldIds]), TEST_WRITE_ATTRIBUTION));

      const mixed = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(mixed.plan!.blocked?.reason).toBe('world_requires_world_facts');

      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET attributed_to = 'assistant' WHERE source_id = $1 AND id = $2`, [SRC, privId]), TEST_WRITE_ATTRIBUTION));
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');

      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: [...worldIds.slice(0, 3), privId], dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_world_facts');

      const worldOnly = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: worldIds, dryRun: true });
      expect([worldOnly.status, worldOnly.plan!.blocked, worldOnly.plan!.moves.length]).toEqual(['would_promote', null, 8]);
      const done = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', facts: worldIds, expect: worldOnly.digest }));
      expect(done.moved).toEqual(worldIds);
      const [stillPriv] = await engine.executeRaw<{ entity_slug: string | null; visibility: string }>(
        `SELECT entity_slug, visibility FROM facts WHERE source_id = $1 AND id = $2`, [SRC, privId]);
      expect(stillPriv).toEqual({ entity_slug: 'alice-example', visibility: 'private' });
    });

    test('cross-visibility tombstone reuse is blocked in BOTH directions (private->world and world->private)', async () => {
      await buildChatBrain('private');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // Direction 1: undone private tombstone cannot be reused by --visibility world.
      const privPrev = await promote(ctx(), { sourceId: SRC, candidate: id, dryRun: true });
      const privDone = await quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, expect: privPrev.digest }));
      expect((await quiet(() => undoPromote(ctx(), privDone.receipt_id!))).page).toBe('deleted');

      const aliceIds = (await facts(`entity_slug = 'alice-example'`)).map(f => Number(f.id));
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, aliceIds]), TEST_WRITE_ATTRIBUTION));
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('target_exists');

      // Direction 2: undone world tombstone cannot be reused by default/private create.
      const sisterId = candidateId(SRC, 'relationship/sister');
      const sisterIds = (await facts(`fact LIKE 'My sister%'`)).map(f => Number(f.id));
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, sisterIds]), TEST_WRITE_ATTRIBUTION));
      const wOpts = { sourceId: SRC, candidate: sisterId, slug: 'people/dana-example', name: 'Dana Example', visibility: 'world' as const };
      const wPrev = await promote(ctx(), { ...wOpts, dryRun: true });
      const wDone = await quiet(() => promote(ctx(), { ...wOpts, expect: wPrev.digest }));
      expect((await quiet(() => undoPromote(ctx(), wDone.receipt_id!))).page).toBe('deleted');

      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, sisterIds]), TEST_WRITE_ATTRIBUTION));
      expect((await promote(ctx(), { sourceId: SRC, candidate: sisterId, slug: 'people/dana-example', name: 'Dana Example', dryRun: true })).plan!.blocked?.reason)
        .toBe('target_exists');
    });

    test('remote and subagent callers are refused with people_owner_only even with --visibility world', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');
      await expect(promote({ ...ctx(), remote: true } as OperationContext, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true }))
        .rejects.toMatchObject({ code: 'people_owner_only' });
      await expect(promote({ ...ctx(), viaSubagent: true } as OperationContext, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true }))
        .rejects.toMatchObject({ code: 'people_owner_only' });
    });

    test('refuses --visibility world on non-personal brains: declared shared, heuristic shared, multi-member, unproven/unknown audience, owner-only, guest, archived, missing sources', async () => {
      await buildChatBrain('world');
      const id = candidateId(SRC, 'alice-example');

      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');

      await engine.unsetConfig(BRAIN_AUDIENCE_KEY);
      await seedMcpClient('client-a', null);
      await seedMcpClient('client-b', null);
      await seedMcpClient('client-c', null);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw('DELETE FROM mcp_request_log');
      await engine.executeRaw('DELETE FROM access_tokens');

      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw('DELETE FROM access_members');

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

      await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"owner_only":true}'::jsonb WHERE id = $1`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw(`UPDATE sources SET config = config - 'owner_only' WHERE id = $1`, [SRC]);

      await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"guest":"true"}'::jsonb WHERE id = $1`, [SRC]);
      const guestBlocked = (await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked!;
      expect(guestBlocked.reason).toBe('world_requires_personal_brain');
      expect(guestBlocked.suggestion).not.toContain('Omit --visibility world to create a private page');
      await engine.executeRaw(`UPDATE sources SET config = config - 'guest' WHERE id = $1`, [SRC]);

      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [SRC]);
      expect((await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true })).plan!.blocked?.reason)
        .toBe('world_requires_personal_brain');
      await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = $1`, [SRC]);
      expect((await worldCreateEligibilityBlock(engine, 'missing-source-example'))?.reason).toBe('world_requires_personal_brain');

      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect(await engine.executeRaw('SELECT 1 FROM people_promotion_receipts')).toEqual([]);
    });

    test('CLI runPeople prints create world page on --visibility world --dry-run and rejects invalid, conflicting, or --into combined --visibility', async () => {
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

        err.length = 0; codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'bogus', '--visibility', 'private', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('Invalid --visibility');

        err.length = 0; codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--visibility', 'world', '--visibility', 'private', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('Conflicting --visibility');

        err.length = 0; codes.length = 0;
        await expect(runPeople(engine, ['promote', id, '--source', SRC, '--into', 'people/alice-example', '--visibility', 'world', '--dry-run'])).rejects.toThrow();
        expect(codes[0]).toBe(2);
        expect(err.join('\n')).toContain('omit --visibility');
      } finally {
        logSpy.mockRestore(); errSpy.mockRestore(); stderrSpy.mockRestore(); exitSpy.mockRestore();
      }
    });

    test('refuses --visibility combined with --into and blocks stale preview/apply or pending-page tampering', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await engine.putPage('people/alice-example-design', {
        type: 'person' as never, title: 'Alice Example (design)', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const id = candidateId(SRC, 'alice-example');

      const w = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'world', dryRun: true });
      expect(w.plan!.blocked?.reason).toBe('visibility_with_into');
      const p = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'private', dryRun: true });
      expect(p.plan!.blocked?.reason).toBe('visibility_with_into');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-example-design', visibility: 'world', expect: w.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'visibility_with_into' });

      const preview = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(preview.plan!.blocked).toBeNull();
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'private', expect: preview.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'no_movable_rows' });

      // Pending receipt at step='moves' whose created page was tampered to visibility='private' refuses preview_changed.
      const pl = preview.plan!;
      const receiptId = '00000000000000aa';
      await engine.insertPeoplePromotionReceipt({
        id: receiptId, source_id: SRC, source_incarnation: pl.source_incarnation, candidate_id: id,
        digest: pl.digest, mode: 'create', target_slug: pl.target, plan: {
          candidate_id: pl.candidate_id, key: pl.key, held: pl.held, mode: pl.mode, target: pl.target, target_revision: pl.target_revision,
          target_private: pl.target_private, title: pl.title, type: pl.type, aliases: pl.aliases, moves: pl.moves, ineligible: pl.ineligible,
        } as unknown as Record<string, unknown>,
      });
      await engine.putPage(pl.target, {
        type: 'person' as never, title: pl.title, compiled_truth: '', timeline: '',
        frontmatter: { visibility: 'private', promoted_from_candidate: id },
      }, { sourceId: SRC });
      await engine.patchPeoplePromotionReceipt(receiptId, { step: 'moves' });
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, expect: pl.digest }))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);
    });

    test('Pass 1 security & cross-cutting regressions: soft-deleted private into:world, step=moves create:world rollback, atomic applyMoves TOCTOU, concurrent purge rollback, and held-key rollback', async () => {
      await buildChatBrain('world');
      await engine.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      const id = candidateId(SRC, 'alice-example');

      // 1. into:world pending receipt + conversation flipped to private AND soft-deleted MUST refuse readers_widen (no alias leak, 0 facts moved).
      await engine.putPage('people/alice-world-target', {
        type: 'person' as never, title: 'Alice World Target', compiled_truth: '# Alice', timeline: '', frontmatter: {},
      }, { sourceId: SRC });
      const iwPrev = await promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-world-target', aliases: ['Alice Example'], dryRun: true });
      const iwp = iwPrev.plan!;
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000061', source_id: SRC, source_incarnation: iwp.source_incarnation, candidate_id: id,
        digest: iwp.digest, mode: 'into', target_slug: iwp.target, plan: {
          candidate_id: iwp.candidate_id, key: iwp.key, held: iwp.held, mode: iwp.mode, target: iwp.target, target_revision: iwp.target_revision,
          target_private: iwp.target_private, title: iwp.title, type: iwp.type, aliases: iwp.aliases, moves: iwp.moves, ineligible: iwp.ineligible,
        } as unknown as Record<string, unknown>,
      });
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{visibility}', '"private"'::jsonb), deleted_at = now() WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
      }, TEST_WRITE_ATTRIBUTION));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-world-target', expect: iwp.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'readers_widen' });
      const targetAfterSoftDel = await engine.readPageSnapshot('people/alice-world-target', { sourceId: SRC });
      expect(targetAfterSoftDel!.page.frontmatter?.aliases).toBeUndefined();
      expect(await facts(`entity_slug = 'people/alice-world-target'`)).toEqual([]);

      // Also: world soft-deleted conversation whose fact flipped to visibility='private' refuses readers_widen (nonWorldFactIds caught even when conversation is soft-deleted).
      const chatBFacts = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = 'conversations/2026-03-04/chat-b' AND entity_slug = 'alice-example'`, [SRC]);
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) - 'visibility' WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
        await tx.executeRaw(`UPDATE facts SET visibility = 'private' WHERE source_id = $1 AND id = $2`, [SRC, Number(chatBFacts[0]!.id)]);
      }, TEST_WRITE_ATTRIBUTION));
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, into: 'people/alice-world-target', expect: iwp.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'readers_widen' });
      expect((await engine.readPageSnapshot('people/alice-world-target', { sourceId: SRC }))!.page.frontmatter?.aliases).toBeUndefined();
      // Restore chat-b and undo the pending into receipt.
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = 'conversations/2026-03-04/chat-b'`, [SRC]);
        await tx.executeRaw(`UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND id = $2`, [SRC, Number(chatBFacts[0]!.id)]);
      }, TEST_WRITE_ATTRIBUTION));
      await quiet(() => undoPromote(ctx(), '0000000000000061'));

      // 2. step='moves' create:world resume rolls back live world page when access.serves flips to 'several' before resume; step='page' with no page stays pending.
      const wPrev = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const wp = wPrev.plan!;
      const storedWorld = {
        candidate_id: wp.candidate_id, key: wp.key, held: wp.held, mode: wp.mode, target: wp.target, target_revision: wp.target_revision,
        target_private: wp.target_private, title: wp.title, type: wp.type, aliases: wp.aliases, moves: wp.moves, ineligible: wp.ineligible,
      };
      // 2a. step='page' with NO created page: stays pending when verifyBefore refuses.
      await engine.insertPeoplePromotionReceipt({
        id: '0000000000000062', source_id: SRC, source_incarnation: wp.source_incarnation, candidate_id: id,
        digest: wp.digest, mode: 'create', target_slug: wp.target, plan: storedWorld as unknown as Record<string, unknown>,
      });
      await engine.setConfig(SERVES_KEY, 'several');
      await expect(promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: wp.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect((await readReceipt(engine, '0000000000000062'))!.state).toBe('pending');
      await engine.unsetConfig(SERVES_KEY);
      await quiet(() => undoPromote(ctx(), '0000000000000062'));

      // 2b. step='moves' with live created world page: verifyBefore('writing anything', true) rolls back DB page AND marks receipt undone!
      const wPrev2 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      let pausedOnce = false;
      let settledMoves = false;
      const engPause = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'patchPeoplePromotionReceipt') {
            return async (rid: string, patch: Record<string, unknown>) => {
              const res = await target.patchPeoplePromotionReceipt(rid, patch as never);
              if (patch.step === 'moves') settledMoves = true;
              return res;
            };
          }
          if (prop === 'transaction') {
            return async (fn: (tx: BrainEngine) => Promise<unknown>) => {
              if (settledMoves && !pausedOnce) {
                return target.transaction(async (tx: BrainEngine) => {
                  const wrappedTx = new Proxy(tx, {
                    get(txTarget, txProp) {
                      if (txProp === 'executeRaw') {
                        return async (sql: string, params?: unknown[]) => {
                          if (!pausedOnce && sql.includes('FROM facts') && sql.includes('FOR UPDATE')) {
                            pausedOnce = true;
                            throw opError('write_pending', 'Paused after page creation.', 'Retry.');
                          }
                          return txTarget.executeRaw(sql, params);
                        };
                      }
                      const tv = Reflect.get(txTarget, txProp);
                      return typeof tv === 'function' ? tv.bind(txTarget) : tv;
                    },
                  });
                  return fn(wrappedTx);
                });
              }
              return target.transaction(fn as never);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(quiet(() => promote(ctx(engPause), { sourceId: SRC, candidate: id, visibility: 'world', expect: wPrev2.digest })))
        .rejects.toMatchObject({ code: 'write_pending' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(1);
      const [pausedRec] = await engine.executeRaw<{ id: string }>(`SELECT id FROM people_promotion_receipts WHERE digest = $1 ORDER BY created_at DESC LIMIT 1`, [wPrev2.digest]);

      // 3. Atomic applyMoves TOCTOU check under tx: flipping access.serves='several' or target visibility='private' refuses inside applyMoves with 0 facts moved!
      await engine.setConfig(SERVES_KEY, 'several');
      await expect(engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        applyMoves(tx, SRC, { receipt_id: pausedRec!.id, target: 'people/alice-example', direction: 'promote', moves: wPrev2.plan!.moves }), TEST_WRITE_ATTRIBUTION)))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);

      // Now resume the paused step='moves' receipt while access.serves='several': verifyBefore rolls back the live world page and marks receipt undone!
      await expect(quiet(() => promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', expect: wPrev2.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);
      expect((await readReceipt(engine, pausedRec!.id))!.state).toBe('undone');
      await engine.unsetConfig(SERVES_KEY);

      // 4. Concurrent purge invalidating receipt between publishPage and verifyBefore('moving any row', false) STILL deletes the created world page!
      const wPrev3 = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const purgeFactId = wPrev3.plan!.moves[0]!.id;
      const engPurge = withPostPageHook(engine, async () => {
        await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
          await tx.executeRaw(`UPDATE people_promotion_receipts SET state = 'invalidated', plan = '{}'::jsonb, invalidated_reason = 'fact_purged' WHERE digest = $1 AND state = 'pending'`, [wPrev3.digest]);
          await tx.executeRaw(`DELETE FROM facts WHERE source_id = $1 AND id = $2`, [SRC, purgeFactId]);
        }, TEST_WRITE_ATTRIBUTION));
      });
      await expect(quiet(() => promote(ctx(engPurge), { sourceId: SRC, candidate: id, visibility: 'world', expect: wPrev3.digest })))
        .rejects.toMatchObject({ code: 'preview_changed' });
      expect(await livePageCount(engine, 'people/alice-example')).toBe(0);

      // 5. Post-publishPage target_adopts_held_key rollback on a held create:world candidate with a pre-existing fact on target (exercises forceDeleteUnchanged: true).
      await quiet(() => recordPeopleVerdict(ctx(), SRC, id, 'mixed_name'));
      const remainingAlice = await facts(`entity_slug = 'alice-example'`);
      const pickIds = remainingAlice.map(f => Number(f.id));
      // Preview with slug people/alice-other (does not adopt key 'alice-example' at plan time), then seed a pre-existing fact on target + alias match right after publishPage.
      const heldPrev = await promote(ctx(), { sourceId: SRC, candidate: id, visibility: 'world', slug: 'people/alice-other', name: 'Alice Other', facts: pickIds, dryRun: true });
      expect(heldPrev.plan!.blocked).toBeNull();
      await engine.transaction(tx => withCoordinatedWrite(tx, [SRC], () =>
        tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, source, visibility)
          VALUES ($1, 'people/alice-other', 'Preexisting fact holding slug', 'conversations/2026-03-01/chat-a', 'test:seed', 'world')`, [SRC]), TEST_WRITE_ATTRIBUTION));
      let injectedAlias = false;
      const engHeldRace = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'resolveAliases') {
            return async (aliases: string[], opts?: unknown) => {
              if (!injectedAlias && await livePageCount(target, 'people/alice-other') === 1) {
                injectedAlias = true;
                await target.executeRaw(`INSERT INTO page_aliases (source_id, slug, alias_norm) VALUES ($1, 'people/alice-other', 'alice-example') ON CONFLICT DO NOTHING`, [SRC]);
              }
              return target.resolveAliases(aliases, opts as never);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(quiet(() => promote(ctx(engHeldRace), { sourceId: SRC, candidate: id, visibility: 'world', slug: 'people/alice-other', name: 'Alice Other', facts: pickIds, expect: heldPrev.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'target_adopts_held_key' });
      expect(injectedAlias).toBe(true);
      expect(await livePageCount(engine, 'people/alice-other')).toBe(0);
      const [heldRec] = await engine.executeRaw<{ state: string }>(`SELECT state FROM people_promotion_receipts WHERE digest = $1 ORDER BY created_at DESC LIMIT 1`, [heldPrev.digest]);
      expect(heldRec!.state).toBe('undone');
    });
  });
}

describe('managed git-backed brain: durable Git HEAD create, undo, and post-page refusal rollback', () => {
  test('--visibility world writes and removes people/<slug>.md in durable Git HEAD, blocks access.serves=several, and rolls back Git HEAD on post-page verifyBefore and runMoves failures', async () => {
    await managedBrain(async ({ engine: db, ctx: managed, root }) => {
      engine = db;
      const id = candidateId(SRC, 'alice-example');
      const rel = 'people/alice-example.md';
      const mdPath = join(root, rel);

      // 1. Shared brain AND access.serves=several refuse without writing to DB or Git HEAD.
      await db.setConfig(BRAIN_AUDIENCE_KEY, 'shared');
      const blockedShared = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(blockedShared.plan!.blocked?.reason).toBe('world_requires_personal_brain');
      await expect(promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: blockedShared.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });

      await db.setConfig(BRAIN_AUDIENCE_KEY, 'personal');
      await db.setConfig(SERVES_KEY, 'several');
      const blockedServes = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect(blockedServes.plan!.blocked?.reason).toBe('world_requires_personal_brain');
      await expect(promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: blockedServes.digest }))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await settleManagedGitEffects(db);
      expect(existsSync(mdPath)).toBe(false);
      expect(await gitHeadHasFile(root, rel)).toBe(false);
      await db.unsetConfig(SERVES_KEY);

      // 2. Post-page verifyBefore refusal rolls back BOTH DB and durable Git HEAD cleanly.
      const prev1 = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const hookedDb = withPostPageHook(db, async () => {
        await db.setConfig(SERVES_KEY, 'several');
      });
      await expect(quiet(() => promote({ ...managed, engine: hookedDb }, { sourceId: SRC, candidate: id, visibility: 'world', expect: prev1.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await settleManagedGitEffects(db);
      expect(await livePageCount(db, 'people/alice-example')).toBe(0);
      expect(existsSync(mdPath)).toBe(false);
      expect(await gitHeadHasFile(root, rel)).toBe(false);
      await db.unsetConfig(SERVES_KEY);

      // 3. Post-page runMoves slot_conflict on managed brain rolls back BOTH DB and durable Git HEAD cleanly.
      const sameConv = await db.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = $1 AND entity_slug = 'alice-example' AND source_markdown_slug = 'conversations/2026-03-01/chat-a' ORDER BY id`, [SRC]);
      const slotIds = [Number(sameConv[0]!.id), Number(sameConv[1]!.id)];
      await db.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE facts SET entity_slug = NULL WHERE source_id = $1 AND id = $2`, [SRC, slotIds[1]!]);
        await tx.executeRaw(`UPDATE facts SET dimension = 'role', value_hash = 'managed-slot', valid_from = '2026-03-01T00:00:00Z' WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, slotIds]);
      }, TEST_WRITE_ATTRIBUTION));
      const prev2 = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      const slotErr = await quiet(() => promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: prev2.digest })).catch(e => e);
      expect(slotErr).toMatchObject({ code: 'people_promote_refused' });
      expect((slotErr as Error).message).toMatch(/observation slot/);
      await settleManagedGitEffects(db);
      expect(await livePageCount(db, 'people/alice-example')).toBe(0);
      expect(existsSync(mdPath)).toBe(false);
      expect(await gitHeadHasFile(root, rel)).toBe(false);
      // Verify red-team#2: pre-move verifyBefore & atomic slot_conflict rollbacks submitted ZERO no-op undo move requests.
      const undoMoves = await db.executeRaw<{ id: string }>(
        `SELECT id::text AS id FROM persistence_requests WHERE source_id = $1 AND intent->>'kind' = $2 AND intent->>'direction' = 'undo'`,
        [SRC, PEOPLE_MOVE_INTENT]);
      expect(undoMoves).toEqual([]);
      await db.transaction(tx => withCoordinatedWrite(tx, [SRC], async () => {
        await tx.executeRaw(`UPDATE facts SET dimension = NULL, value_hash = NULL, valid_from = NULL WHERE source_id = $1 AND id = ANY($2::bigint[])`, [SRC, slotIds]);
        await tx.executeRaw(`UPDATE facts SET entity_slug = 'alice-example' WHERE source_id = $1 AND id = $2`, [SRC, slotIds[1]!]);
      }, TEST_WRITE_ATTRIBUTION));

      // 3b. Managed step='moves' resume rollback in DB + durable Git HEAD + managed coordinator preparePeopleMove atomic TOCTOU rejection.
      const prev3 = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      let threwPendingManaged = false;
      const hookedPendingManaged = new Proxy(db, {
        get(target, prop) {
          if (prop === 'patchPeoplePromotionReceipt') {
            return async (rid: string, patch: Record<string, unknown>) => {
              if (patch.move_request_id && !threwPendingManaged) {
                threwPendingManaged = true;
                throw opError('write_pending', 'Managed move pending.', 'Retry.');
              }
              return target.patchPeoplePromotionReceipt(rid, patch as never);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(quiet(() => promote({ ...managed, engine: hookedPendingManaged }, { sourceId: SRC, candidate: id, visibility: 'world', expect: prev3.digest })))
        .rejects.toMatchObject({ code: 'write_pending' });
      await settleManagedGitEffects(db);
      expect(await livePageCount(db, 'people/alice-example')).toBe(1);
      expect(await gitHeadHasFile(root, rel)).toBe(true);
      const [managedRec] = await db.executeRaw<{ id: string }>(`SELECT id FROM people_promotion_receipts WHERE digest = $1 ORDER BY created_at DESC LIMIT 1`, [prev3.digest]);

      // Flip access.serves='several' and submit managed_maintenance_people_move directly through coordinator: preparePeopleMove -> applyMoves MUST refuse atomically!
      await db.setConfig(SERVES_KEY, 'several');
      const auth = (await maintenancePreflight(db, SRC))!;
      const coordErr = await submitDatabaseMaintenanceIntent(db, auth, PEOPLE_MOVE_ANCHOR, {
        kind: PEOPLE_MOVE_INTENT, expected_revision: null, receipt_id: managedRec!.id, target: 'people/alice-example', direction: 'promote', moves: prev3.plan!.moves,
      }, '00000000-0000-4000-8000-000000000099').catch(e => e);
      expect(coordErr).toMatchObject({ code: 'people_promote_refused' });
      expect(await facts(`entity_slug = 'people/alice-example'`)).toEqual([]);

      // Now resume the paused managed step='moves' receipt while access.serves='several': rolls back BOTH DB AND durable Git HEAD!
      await expect(quiet(() => promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: prev3.digest })))
        .rejects.toMatchObject({ code: 'people_promote_refused', reason: 'world_requires_personal_brain' });
      await settleManagedGitEffects(db);
      expect(await livePageCount(db, 'people/alice-example')).toBe(0);
      expect(existsSync(mdPath)).toBe(false);
      expect(await gitHeadHasFile(root, rel)).toBe(false);
      expect((await readReceipt(db, managedRec!.id))!.state).toBe('undone');
      await db.unsetConfig(SERVES_KEY);

      // 4. Clean personal brain --visibility world commits to durable Git HEAD and undo removes it from Git HEAD.
      const preview = await promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', dryRun: true });
      expect([preview.status, preview.plan!.blocked, preview.plan!.target_private]).toEqual(['would_promote', null, false]);
      const done = await quiet(() => promote(managed, { sourceId: SRC, candidate: id, visibility: 'world', expect: preview.digest }));
      expect([done.status, done.page, done.moved.length]).toEqual(['promoted', 'created', 9]);
      await settleManagedGitEffects(db);
      expect(existsSync(mdPath)).toBe(true);
      expect(readFileSync(mdPath, 'utf8')).toContain('visibility: world');
      expect(await gitHeadHasFile(root, rel)).toBe(true);
      expect(await gitHeadFileText(root, rel)).toContain('visibility: world');
      expect((await facts(`entity_slug = 'people/alice-example'`)).length).toBe(9);

      const undone = await quiet(() => undoPromote(managed, done.receipt_id!));
      expect([undone.status, undone.restored.length, undone.page]).toEqual(['undone', 9, 'deleted']);
      await settleManagedGitEffects(db);
      expect(existsSync(mdPath)).toBe(false);
      expect(await gitHeadHasFile(root, rel)).toBe(false);
    }, {
      setup: async ({ engine: db, root }) => {
        writeFileSync(join(root, '.gitignore'), '\n');
        durableGitRepo(root, ['.gitignore']);
        engine = db;
        await buildChatBrain('world');
      },
    });
  }, 180_000);
});
