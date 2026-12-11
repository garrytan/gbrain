/**
 * #10842: gbrain people candidates / promote cross-source --into-source (defaulting to checking default)
 * and opt-in --visibility world strictly on brain.audience=personal when all selected facts are world.
 *
 * 1. Protects: multi-source personal brains match canonical default people/ pages during candidates & promote --into,
 *    and world-posture personal brains can opt into --visibility world when brain.audience=personal and all selected
 *    facts are world, while private facts and private conversations NEVER widen to a world page and shared/undeclared
 *    brains refuse --visibility world.
 * 2. Fails when: candidates misses default people/ pages, promote --into fails target_missing across sources, undo or
 *    purge misses cross-source targets, --visibility world works on shared/undeclared brains or widens any private fact.
 * 3. PGLite and Postgres via testBackends().
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { listCandidates } from '../src/core/people/candidates.ts';
import { planPromote } from '../src/core/people/plan.ts';
import { promote, undoPromote } from '../src/core/people/promote.ts';
import { sweepPeopleStores } from '../src/core/people/purge.ts';
import { inheritRelinkedEntities } from '../src/core/facts/conversation-relink-carry.ts';
import { scanFactsHome } from '../src/core/facts/facts-home.ts';
import { unlinkedNamesakes } from '../src/core/facts/question-recall.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(180_000);

const CHAT_SRC = 'chatgpt-web';
const DEFAULT_SRC = 'default';

const fact = (text: string, entity: string | null): ExtractedFact =>
  ({ fact: text, kind: 'fact', entity_slug: entity, confidence: 0.9, source: 'test', notability: 'high' }) as ExtractedFact;

const CHATS: Array<{ slug: string; date: string; facts: ExtractedFact[] }> = [
  { slug: 'conversations/2026-03-01/chat-a', date: '2026-03-01', facts: [
    fact('Alice Example joined Acme Example as head of design.', 'Alice Example'),
    fact('Alice Example prefers morning meetings.', 'Alice Example'),
    fact('Dana Example founded Widget Co.', 'Dana Example'),
    fact('Dana Example lives in Porto.', 'Dana Example'),
  ] },
  { slug: 'conversations/2026-03-05/chat-b', date: '2026-03-05', facts: [
    fact('Alice Example is hiring two designers.', 'Alice Example'),
    fact('Alice Example goes by Ali on design reviews.', 'Alice Example'),
    fact('Dana Example likes espresso.', 'Dana Example'),
    fact('Dana Example teaches pottery.', 'Dana Example'),
  ] },
  { slug: 'conversations/2026-03-11/chat-c', date: '2026-03-11', facts: [
    fact('Alice Example runs on Sundays.', 'Alice Example'),
    fact('Dana Example is planning a trip to Kyoto.', 'Dana Example'),
  ] },
];

for (const backend of testBackends()) describe(`[${backend}] #10842 people promote cross-source & --visibility world`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  }, 180_000);

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await close?.();
  }, 120_000);

  const ctx = (sourceId = CHAT_SRC): OperationContext => ({
    engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }) as unknown as OperationContext;

  async function resetAndSeed(opts: { visibility: 'private' | 'world'; audience?: 'personal' | 'shared'; privateConvSlug?: string }) {
    await engine.executeRaw('DELETE FROM people_promotion_receipts');
    await engine.executeRaw('DELETE FROM people_candidate_labels');
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM page_aliases');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING", [CHAT_SRC]);
    await engine.unsetConfig('brain.audience');
    if (opts.audience) await engine.setConfig('brain.audience', opts.audience);
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('facts.default_visibility', opts.visibility);
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');

    for (const chat of CHATS) {
      const fm: Record<string, unknown> = { date: chat.date, ...(opts.privateConvSlug === chat.slug ? { visibility: 'private' } : {}) };
      await engine.putPage(chat.slug, {
        type: 'conversation' as never, title: `Conversation ${chat.date}`, timeline: '', frontmatter: fm,
        effective_date: new Date(chat.date), effective_date_source: 'date',
        compiled_truth: chat.facts.map((f, i) => `**user** (${chat.date} 9:0${i} AM): ${f.fact}`).join('\n'),
      }, { sourceId: CHAT_SRC });
      await disposePersistenceConsumer(engine);
      const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await runExtractConversationFactsCore(engine, {
          sourceId: CHAT_SRC, slugs: [chat.slug], sleepMs: 0, overrideDisabled: true, workers: 1,
          extractor: async () => chat.facts.map(f => ({ ...f })),
        });
      } finally { spy.mockRestore(); }
    }
  }

  test('Gap 1: candidates in chat source detects canonical default people/ page; promote --into merges cross-source and undo reverses it', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    await importFromContent(engine, 'people/alice-example',
      '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n\nCanonical page in default.\n',
      { sourceId: DEFAULT_SRC, noEmbed: true });

    const listed = await listCandidates(engine, CHAT_SRC);
    const alice = listed.candidates.find(c => c.key === 'alice-example')!;
    expect(alice).toBeDefined();
    expect(alice.duplicate.status).toBe('merge_suggestion');
    expect(alice.duplicate.pages).toEqual(['people/alice-example']);
    expect(alice.duplicate.source_id).toBe(DEFAULT_SRC);

    // Dry-run without explicit --into-source resolves default automatically
    const preview = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', aliases: ['Ali'], dryRun: true,
    });
    expect(preview.status).toBe('would_promote');
    expect(preview.plan!.target_source_id).toBe(DEFAULT_SRC);
    expect(preview.plan!.moves.length).toBe(5);

    const applied = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', aliases: ['Ali'], expect: preview.digest,
    });
    expect(applied.status).toBe('promoted');
    expect(applied.page).toBe('aliases_added');
    expect(applied.moved.length).toBe(5);

    // Aliases added on default:people/alice-example; facts updated in chatgpt-web
    const defPage = (await engine.readPageSnapshot('people/alice-example', { sourceId: DEFAULT_SRC }))!;
    expect(defPage.page.frontmatter?.aliases).toEqual(['Ali']);
    const afterList = await listCandidates(engine, CHAT_SRC);
    expect(afterList.candidates.find(c => c.key === 'alice-example')).toBeUndefined();

    // Undo restores facts in chatgpt-web and removes alias from default:people/alice-example
    const undone = await undoPromote(ctx(), applied.receipt_id!, CHAT_SRC);
    expect(undone.status).toBe('undone');
    expect(undone.restored.length).toBe(5);
    expect(undone.page).toBe('aliases_removed');
    const defAfterUndo = (await engine.readPageSnapshot('people/alice-example', { sourceId: DEFAULT_SRC }))!;
    expect(defAfterUndo.page.frontmatter?.aliases).toBeUndefined();
  });

  test('Gap 1: purging target page in default invalidates cross-source receipt in chat source', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    await importFromContent(engine, 'people/alice-example',
      '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n',
      { sourceId: DEFAULT_SRC, noEmbed: true });
    const alice = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'alice-example')!;
    const preview = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC, dryRun: true,
    });
    const applied = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC, expect: preview.digest,
    });
    const swept = await engine.transaction(tx => sweepPeopleStores(tx, DEFAULT_SRC, { slugs: ['people/alice-example'] }));
    expect(swept.people_promotion_receipts).toBe(1);
    await expect(undoPromote(ctx(), applied.receipt_id!, CHAT_SRC)).rejects.toMatchObject({ code: 'people_undo_refused' });
  });

  test('Gap 2: --visibility world creates world page on brain.audience=personal when all selected facts are world, and refuses on shared/undeclared/private', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    const dana = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    expect(dana).toBeDefined();

    // Default without --visibility still refuses world_to_private (unchanged default)
    const defaultPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id });
    expect(defaultPlan.blocked?.reason).toBe('no_movable_rows');
    expect(defaultPlan.ineligible.every(i => i.reason === 'world_to_private')).toBe(true);

    // Undeclared audience refuses --visibility world
    await engine.unsetConfig('brain.audience');
    const undeclaredPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, visibility: 'world' });
    expect(undeclaredPlan.blocked?.reason).toBe('visibility_world_requires_personal');

    // Shared audience refuses --visibility world
    await engine.setConfig('brain.audience', 'shared');
    const sharedPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, visibility: 'world' });
    expect(sharedPlan.blocked?.reason).toBe('visibility_world_requires_personal');

    // Personal audience with mixed private + world fact refuses unless only world facts are selected
    await engine.setConfig('brain.audience', 'personal');
    const firstFactId = dana.facts[0]!.id;
    await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [firstFactId]);
    const mixedPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, visibility: 'world' });
    expect(mixedPlan.blocked?.reason).toBe('private_fact_in_world_promote');

    // Selecting ONLY the world fact ids succeeds and leaves the private fact strictly private/unmoved
    const worldIds = dana.facts.slice(1).map(f => f.id);
    const worldOnlyPreview = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: dana.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', facts: worldIds, dryRun: true,
    });
    expect(worldOnlyPreview.status).toBe('would_promote');
    expect(worldOnlyPreview.plan!.target_private).toBe(false);
    expect(worldOnlyPreview.plan!.target_source_id).toBe(DEFAULT_SRC);

    const applied = await promote(ctx(), {
      sourceId: CHAT_SRC, candidate: dana.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', facts: worldIds, expect: worldOnlyPreview.digest,
    });
    expect(applied.status).toBe('promoted');
    expect(applied.moved.sort((a, b) => a - b)).toEqual(worldIds.sort((a, b) => a - b));
    const createdPage = (await engine.readPageSnapshot('people/dana-example', { sourceId: DEFAULT_SRC }))!;
    expect(String(createdPage.page.frontmatter?.visibility ?? '')).not.toBe('private');
    // Private fact stayed strictly private and unmoved!
    const [privRow] = await engine.executeRaw<{ visibility: string; entity_slug: string | null }>('SELECT visibility, entity_slug FROM facts WHERE id = $1', [firstFactId]);
    expect(privRow).toEqual({ visibility: 'private', entity_slug: 'dana-example' });

    // Undo deletes the world page in default and restores facts in chatgpt-web
    const undone = await undoPromote(ctx(), applied.receipt_id!, CHAT_SRC);
    expect(undone.status).toBe('undone');
    expect(undone.page).toBe('deleted');
    expect(undone.restored.sort((a, b) => a - b)).toEqual(worldIds.sort((a, b) => a - b));
  });

  test('Gap 2 security: world fact on a private conversation page refuses readers_widen, audience flip after preview refuses, and --into visibility mismatch refuses', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal', privateConvSlug: CHATS[0]!.slug });
    const dana = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    // Naturally extracted facts on a private conversation are private -> blocked by private_fact_in_world_promote
    const natPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, visibility: 'world' });
    expect(natPlan.blocked?.reason).toBe('private_fact_in_world_promote');
    // Even if a fact row itself is marked visibility='world' on a private conversation, readersWiden still refuses
    await engine.executeRaw("UPDATE facts SET visibility = 'world' WHERE source_id = $1 AND source_markdown_slug = $2", [CHAT_SRC, CHATS[0]!.slug]);
    const widenedPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, visibility: 'world' });
    expect(widenedPlan.blocked?.reason).toBe('readers_widen');

    // --visibility world with --into targeting an existing private page refuses visibility_mismatch
    await importFromContent(engine, 'people/private-alice', '---\ntype: person\ntitle: Private Alice\nvisibility: private\n---\n\n# Private Alice\n', { sourceId: DEFAULT_SRC, noEmbed: true });
    const mismatchPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, into: 'people/private-alice', intoSource: DEFAULT_SRC, visibility: 'world' });
    expect(mismatchPlan.blocked?.reason).toBe('visibility_mismatch');

    // Nonexistent --into-source blocks with target_source_missing
    const missingSrc = await planPromote(engine, { sourceId: CHAT_SRC, candidate: dana.candidate_id, intoSource: 'no-such-source' });
    expect(missingSrc.blocked?.reason).toBe('target_source_missing');

    // Flipping brain.audience from personal to shared AFTER preview refuses on apply
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    const dana2 = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    const okPreview = await promote(ctx(), { sourceId: CHAT_SRC, candidate: dana2.candidate_id, visibility: 'world', dryRun: true });
    expect(okPreview.status).toBe('would_promote');
    await engine.setConfig('brain.audience', 'shared');
    await expect(promote(ctx(), { sourceId: CHAT_SRC, candidate: dana2.candidate_id, visibility: 'world', expect: okPreview.digest })).rejects.toMatchObject({ code: 'people_promote_refused' });
  });

  test('Review fixes: cross-source promote survives relink carry, facts-home, federated recall, and refuses local namesakes', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n', { sourceId: DEFAULT_SRC, noEmbed: true });
    const alice = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'alice-example')!;
    const preview = await promote(ctx(), { sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', dryRun: true });
    expect(preview.status).toBe('would_promote');
    const applied = await promote(ctx(), { sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', expect: preview.digest });
    expect(applied.status).toBe('promoted');

    // 1. facts-home classifies cross-source promoted unfenced rows as entity_page_exists (not entity_page_missing / homeable)
    await engine.executeRaw("UPDATE facts SET row_num = NULL WHERE source_id = $1 AND id = $2", [CHAT_SRC, applied.moved[0]!]);
    const homeScan = await scanFactsHome(engine, CHAT_SRC);
    expect(homeScan.counts.entity_page_missing).toBe(0);
    expect(homeScan.homeable).toEqual([]);
    expect(homeScan.counts.entity_page_exists).toBeGreaterThanOrEqual(1);

    // 2. conversation-relink-carry preserves the cross-source promoted entity across re-extraction
    const carried = await inheritRelinkedEntities<{ fact: string; entity_slug: string | null; context: string | null }>(engine, CHAT_SRC, CHATS[0]!.slug, [
      { fact: CHATS[0]!.facts[0]!.fact, entity_slug: null, context: null },
    ], { activeScope: { kind: 'all' } });
    expect(carried[0]?.entity_slug).toBe('people/alice-example');

    // 3. unlinkedNamesakes collapses cross-source promoted (chat, people/alice-example) into (default, people/alice-example)
    const namesakes = await unlinkedNamesakes(engine, [
      [{ source_id: DEFAULT_SRC, entity_slug: 'people/alice-example' }],
      [{ source_id: CHAT_SRC, entity_slug: 'people/alice-example' }],
    ]);
    expect(namesakes).toBeNull();

    // 4. Local namesake in CHAT_SRC blocks cross-source promote into default:people/alice-example
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n', { sourceId: DEFAULT_SRC, noEmbed: true });
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Other Alice\n---\n\n# Other Alice\n', { sourceId: CHAT_SRC, noEmbed: true });
    const alice2 = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'alice-example')!;
    const collisionPlan = await planPromote(engine, { sourceId: CHAT_SRC, candidate: alice2.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC });
    expect(collisionPlan.blocked?.reason).toBe('target_exists');
  });

  test('Review fixes: cross-source credential audience widening, withdrawn-before-publish, incarnation drift, multi-source undo, and world-create purge', async () => {
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n', { sourceId: DEFAULT_SRC, noEmbed: true });
    const alice = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'alice-example')!;

    // 1. Access token granted ONLY default (cannot read CHAT_SRC) blocks cross-source promote with readers_widen
    await engine.executeRaw(
      "INSERT INTO access_tokens (name, token_hash, scopes, source_grant, source_id) VALUES ('default-only', 'hash-default-only', ARRAY['read'], 'scalar', $1)",
      [DEFAULT_SRC],
    );
    const tokBlocked = await planPromote(engine, { sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC });
    expect(tokBlocked.blocked?.reason).toBe('readers_widen');
    await engine.executeRaw("DELETE FROM access_tokens WHERE name = 'default-only'");

    // 2. OAuth client granted ONLY default blocks cross-source promote with readers_widen; federated grant including CHAT_SRC allows it
    await engine.executeRaw(
      "INSERT INTO oauth_clients (client_id, client_name, source_id, federated_read) VALUES ('client-default-only', 'Default Only', $1, '{}')",
      [DEFAULT_SRC],
    );
    const clientBlocked = await planPromote(engine, { sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC });
    expect(clientBlocked.blocked?.reason).toBe('readers_widen');
    await engine.executeRaw("UPDATE oauth_clients SET federated_read = ARRAY[$1::text, $2::text] WHERE client_id = 'client-default-only'", [DEFAULT_SRC, CHAT_SRC]);
    const clientAllowed = await planPromote(engine, { sourceId: CHAT_SRC, candidate: alice.candidate_id, into: 'people/alice-example', intoSource: DEFAULT_SRC });
    expect(clientAllowed.blocked).toBeNull();
    await engine.executeRaw("DELETE FROM oauth_clients WHERE client_id = 'client-default-only'");

    // 3. Withdrawing a planned fact before world-page creation refuses BEFORE publishPage (page stays absent)
    const dana = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    const worldPrev = await promote(ctx(), { sourceId: CHAT_SRC, candidate: dana.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', dryRun: true });
    expect(worldPrev.status).toBe('would_promote');
    // Insert a pending receipt directly to simulate resume after withdrawal
    await engine.insertPeoplePromotionReceipt({
      id: 'resumewithdrawn1', source_id: CHAT_SRC, source_incarnation: worldPrev.plan!.source_incarnation,
      candidate_id: dana.candidate_id, digest: worldPrev.digest, mode: 'create', target_slug: 'people/dana-example',
      plan: {
        candidate_id: worldPrev.plan!.candidate_id, key: worldPrev.plan!.key, held: worldPrev.plan!.held,
        mode: worldPrev.plan!.mode, target: worldPrev.plan!.target, target_source_id: DEFAULT_SRC,
        target_source_incarnation: worldPrev.plan!.target_source_incarnation, target_revision: null,
        target_private: false, title: worldPrev.plan!.title, type: worldPrev.plan!.type,
        aliases: worldPrev.plan!.aliases, moves: worldPrev.plan!.moves, ineligible: worldPrev.plan!.ineligible,
      },
    });
    await engine.executeRaw("UPDATE facts SET expired_at = now() WHERE source_id = $1 AND id = $2", [CHAT_SRC, worldPrev.plan!.moves[0]!.id]);
    await expect(promote(ctx(), { sourceId: CHAT_SRC, candidate: dana.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', expect: worldPrev.digest }))
      .rejects.toMatchObject({ code: 'preview_changed' });
    expect(await engine.getPage('people/dana-example', { sourceId: DEFAULT_SRC })).toBeNull();

    // 3b. Target source incarnation drift (removed & recreated) between preview and resume refuses preview_changed before publishPage
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    const RECREATED_SRC = 'target-recreated-10842';
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, '{}'::jsonb)", [RECREATED_SRC]);
    const danaInc = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    const incPrev = await promote(ctx(), { sourceId: CHAT_SRC, candidate: danaInc.candidate_id, intoSource: RECREATED_SRC, visibility: 'world', dryRun: true });
    expect(incPrev.plan!.target_source_incarnation).toBeTruthy();
    await engine.insertPeoplePromotionReceipt({
      id: 'resumeincdrift01', source_id: CHAT_SRC, source_incarnation: incPrev.plan!.source_incarnation,
      candidate_id: danaInc.candidate_id, digest: incPrev.digest, mode: 'create', target_slug: 'people/dana-example',
      plan: {
        candidate_id: incPrev.plan!.candidate_id, key: incPrev.plan!.key, held: incPrev.plan!.held,
        mode: incPrev.plan!.mode, target: incPrev.plan!.target, target_source_id: RECREATED_SRC,
        target_source_incarnation: incPrev.plan!.target_source_incarnation, target_revision: null,
        target_private: false, title: incPrev.plan!.title, type: incPrev.plan!.type,
        aliases: incPrev.plan!.aliases, moves: incPrev.plan!.moves, ineligible: incPrev.plan!.ineligible,
      },
    });
    await engine.executeRaw("DELETE FROM sources WHERE id = $1", [RECREATED_SRC]);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, '{}'::jsonb)", [RECREATED_SRC]);
    await expect(promote(ctx(), { sourceId: CHAT_SRC, candidate: danaInc.candidate_id, intoSource: RECREATED_SRC, visibility: 'world', expect: incPrev.digest }))
      .rejects.toMatchObject({ code: 'preview_changed' });
    expect(await engine.getPage('people/dana-example', { sourceId: RECREATED_SRC })).toBeNull();

    // 4. Multi-source undo: chat-a creates default:people/dana-example, chat-b merges facts without aliases; undoing chat-a keeps the page
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    const CHAT_B = 'chat-b-10842';
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING", [CHAT_B]);
    for (const [ci, c] of CHATS.entries()) {
      await importFromContent(engine, c.slug, `---\ntype: conversation\ntitle: ${c.slug}\ndate: ${c.date}\n---\n\nDana Example in B.\n`, { sourceId: CHAT_B, noEmbed: true });
      const count = ci === 0 ? 2 : ci === 1 ? 2 : 1;
      for (let k = 0; k < count; k++) {
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source_markdown_slug, source, valid_from, attributed_to)
           VALUES ($1, 'dana-example', $2, 'fact', 'world', $3, 'cli:extract-conversation-facts', $4::timestamptz, 'user')`,
          [CHAT_B, `Dana Example note B ${ci}-${k}`, c.slug, c.date],
        );
      }
    }
    const danaA = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    const prevA = await promote(ctx(), { sourceId: CHAT_SRC, candidate: danaA.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', dryRun: true });
    const appA = await promote(ctx(), { sourceId: CHAT_SRC, candidate: danaA.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', expect: prevA.digest });
    expect(appA.page).toBe('created');
    const danaB = (await listCandidates(engine, CHAT_B)).candidates.find(c => c.key === 'dana-example')!;
    const prevB = await promote(ctx(CHAT_B), { sourceId: CHAT_B, candidate: danaB.candidate_id, into: 'people/dana-example', intoSource: DEFAULT_SRC, dryRun: true });
    const appB = await promote(ctx(CHAT_B), { sourceId: CHAT_B, candidate: danaB.candidate_id, into: 'people/dana-example', intoSource: DEFAULT_SRC, expect: prevB.digest });
    expect(appB.status).toBe('promoted');
    expect(appB.page).toBe('unchanged');
    const undoA = await undoPromote(ctx(), appA.receipt_id!, CHAT_SRC);
    expect(undoA.page).toBe('kept_in_use');
    expect(await engine.getPage('people/dana-example', { sourceId: DEFAULT_SRC })).not.toBeNull();

    // 5. create-world-cross-source × purge state-matrix cell: sweeping DEFAULT_SRC invalidates receipt and clears plan
    await resetAndSeed({ visibility: 'world', audience: 'personal' });
    const danaP = (await listCandidates(engine, CHAT_SRC)).candidates.find(c => c.key === 'dana-example')!;
    const prevP = await promote(ctx(), { sourceId: CHAT_SRC, candidate: danaP.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', dryRun: true });
    const appP = await promote(ctx(), { sourceId: CHAT_SRC, candidate: danaP.candidate_id, intoSource: DEFAULT_SRC, visibility: 'world', expect: prevP.digest });
    const swept = await sweepPeopleStores(engine, DEFAULT_SRC, { slugs: ['people/dana-example'] });
    expect(swept.people_promotion_receipts).toBeGreaterThanOrEqual(1);
    const [recAfter] = await engine.executeRaw<{ state: string; plan: Record<string, unknown> }>(
      'SELECT state, plan FROM people_promotion_receipts WHERE id = $1', [appP.receipt_id!],
    );
    expect(recAfter?.state).toBe('invalidated');
    expect(Object.keys(recAfter?.plan ?? {})).toEqual([]);
  });
});
