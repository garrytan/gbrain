/**
 * comm-feat-1211 Pick G1 (#10895 Pt 1, @patobiskoto):
 * Include conversation-derived facts in the decide conflict sweep (conflictNeighbours
 * + eligibleCandidate), apply DB-only supersede cleanly on accept/undo, and guarantee
 * re-sync / re-extraction never resurrects a superseded conversation-derived fact.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { conflictNeighbours, insertProposal } from '../../src/core/ai/decide/proposals-store.ts';
import { DEFAULT_S9_CONFLICT_BAND, eligibleCandidate } from '../../src/core/ai/decide/conflict.ts';
import { applyProposalAction, rejectProposal } from '../../src/core/facts/proposal-supersede.ts';
import { publishConversationFacts, replaceConversationFacts } from '../../src/core/facts/conversation-publication.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../../src/core/facts/audit-sources.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

function unitVec(cosWithE0: number, dims = 1536): Float32Array {
  const v = new Float32Array(dims);
  v[0] = cosWithE0;
  v[1] = Math.sqrt(Math.max(0, 1 - cosWithE0 * cosWithE0));
  return v;
}

for (const kind of testBackends()) {
  describe('G1 (#10895 Pt 1): conversation-derived facts in decide conflict sweep (' + kind + ')', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema({ embedding: { dimensions: 1536, model: 'openai:text-embedding-3-large' } });
        engine = pg;
        close = () => pg.disconnect();
      }
    }, 120_000);

    afterAll(async () => { await close?.(); }, 60_000);

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM decide_proposals');
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
    });

    async function seedConvFact(opts: {
      entity: string;
      convSlug: string;
      fact: string;
      vecCos: number;
      rowNum: number;
      visibility?: 'private' | 'world';
      validFrom?: string;
    }): Promise<number> {
      const vec = unitVec(opts.vecCos);
      const vecStr = '[' + Array.from(vec).join(',') + ']';
      const [row] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, embedding, embedding_model, embedded_text_hash) VALUES ('default', $1, $2, 'fact', $8, $3, $4, $5, $6::timestamptz, $7::vector, 'test:embed', md5($2)) RETURNING id",
        [
          opts.entity,
          opts.fact,
          CONVERSATION_FACTS_SOURCE_PREFIX + ':v2',
          opts.convSlug,
          opts.rowNum,
          opts.validFrom ?? '2026-04-01T00:00:00Z',
          vecStr,
          opts.visibility ?? 'private',
        ],
      );
      return Number(row!.id);
    }

    test('conflictNeighbours returns conversation-derived neighbour within S9ConflictBand and excludes below-band & other-page fences', async () => {
      const oldId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-01/chat-1',
        fact: 'Alice lives in Seattle.',
        vecCos: 0.92,
        rowNum: 1,
      });
      const farId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-02/chat-far',
        fact: 'Alice prefers dark roast coffee.',
        vecCos: 0.5,
        rowNum: 1,
      });
      const vecStr = '[' + Array.from(unitVec(0.95)).join(',') + ']';
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, embedding, embedding_model, embedded_text_hash) VALUES ('default', 'people/alice-example', 'Alice advises Acme.', 'fact', 'private', 'markdown-fence', 'companies/acme-example', 1, $1::vector, 'test:embed', md5('Alice advises Acme.'))",
        [vecStr],
      );
      const newId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-05/chat-2',
        fact: 'Alice lives in Austin.',
        vecCos: 1.0,
        rowNum: 1,
        validFrom: '2026-04-05T00:00:00Z',
      });

      const neighbours = await conflictNeighbours(engine, newId, 'default', DEFAULT_S9_CONFLICT_BAND);
      expect(neighbours.map((n) => n.id)).toEqual([oldId]);
      expect(neighbours.some((n) => n.id === farId)).toBe(false);

      const factObj = { id: newId, source_id: 'default', entity_slug: 'people/alice-example', visibility: 'private' };
      expect(eligibleCandidate(factObj, neighbours[0]!, Date.now(), DEFAULT_S9_CONFLICT_BAND)).toBe(true);
    });

    test('accept supersedes conversation-derived fact in DB without touching conversation fence, and re-extraction never resurrects it', async () => {
      await engine.putPage('people/alice-example', {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice Example profile.',
      });
      const convBody = [
        '# Chat 1',
        '',
        'User: I live in Seattle.',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | Unrelated quoted row | fact | 1.0 | private | medium | 2026-04-01 |  | chat |  |',
        '<!--- gbrain:facts:end -->',
      ].join('\n');
      await engine.putPage('conversations/claude-code/2026-04-01/chat-1', {
        type: 'conversation',
        title: 'Chat 1',
        compiled_truth: convBody,
      });
      await engine.putPage('conversations/claude-code/2026-04-05/chat-2', {
        type: 'conversation',
        title: 'Chat 2',
        compiled_truth: 'User: I moved to Austin.',
      });

      const oldId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-01/chat-1',
        fact: 'Alice lives in Seattle.',
        vecCos: 0.92,
        rowNum: 1,
        validFrom: '2026-04-01T00:00:00Z',
      });
      const newId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-05/chat-2',
        fact: 'Alice moved to Austin.',
        vecCos: 1.0,
        rowNum: 1,
        validFrom: '2026-04-05T00:00:00Z',
      });

      const proposalId = await insertProposal(engine, {
        source_id: 'default',
        sweep_id: 'sweep-conv-1',
        pair_index: 0,
        old_fact_id: oldId,
        new_fact_id: newId,
        direction: 'new_supersedes_old',
        p_supersede: 0.95,
        threshold: 0.8,
        proposal_floor: 0.5,
        model_resolved: 'test:model',
      });
      expect(proposalId).not.toBeNull();

      const accepted = await applyProposalAction(engine, proposalId!, 'accept');
      expect(accepted).toMatchObject({ id: proposalId!, action: 'accept', status: 'accepted' });

      const convPage = await engine.getPage('conversations/claude-code/2026-04-01/chat-1');
      expect(convPage?.compiled_truth).toBe(convBody);

      const [oldAfter] = await engine.executeRaw<{ expired_at: string | null; valid_until: string | null; superseded_by: number | null }>(
        'SELECT expired_at, valid_until, superseded_by FROM facts WHERE id = $1',
        [oldId],
      );
      expect(oldAfter?.expired_at).not.toBeNull();
      expect(oldAfter?.valid_until).not.toBeNull();
      expect(Number(oldAfter?.superseded_by)).toBe(newId);

      await publishConversationFacts(
        engine,
        'default',
        'conversations/claude-code/2026-04-01/chat-1',
        [
          {
            fact: 'Alice lives in Seattle.',
            kind: 'fact',
            entity_slug: 'people/alice-example',
            visibility: 'private',
            source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v2',
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          },
          {
            fact: 'Alice owns a blue bicycle.',
            kind: 'fact',
            entity_slug: 'people/alice-example',
            visibility: 'private',
            source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v2',
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          },
        ],
        { scope: 'full' },
      );

      const active = await engine.executeRaw<{ id: number; fact: string }>(
        "SELECT id, fact FROM facts WHERE source_id = 'default' AND entity_slug = 'people/alice-example' AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) ORDER BY id",
      );
      expect(active.map((r) => r.fact)).toEqual(['Alice moved to Austin.', 'Alice owns a blue bicycle.']);

      const [oldStill] = await engine.executeRaw<{ expired_at: string | null; valid_until: string | null; superseded_by: number | null }>(
        'SELECT expired_at, valid_until, superseded_by FROM facts WHERE id = $1',
        [oldId],
      );
      expect(oldStill?.expired_at).not.toBeNull();
      expect(oldStill?.valid_until).not.toBeNull();
      expect(Number(oldStill?.superseded_by)).toBe(newId);
    });

    test('undo restores a DB-only superseded conversation-derived fact', async () => {
      const oldId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-01/chat-u1',
        fact: 'Alice uses Neovim.',
        vecCos: 0.92,
        rowNum: 1,
      });
      const newId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-05/chat-u2',
        fact: 'Alice switched to Helix.',
        vecCos: 1.0,
        rowNum: 1,
        validFrom: '2026-04-05T00:00:00Z',
      });
      const proposalId = await insertProposal(engine, {
        source_id: 'default',
        sweep_id: 'sweep-conv-undo',
        pair_index: 0,
        old_fact_id: oldId,
        new_fact_id: newId,
        direction: 'new_supersedes_old',
        p_supersede: 0.93,
        threshold: 0.8,
        proposal_floor: 0.5,
        model_resolved: 'test:model',
      });
      expect((await applyProposalAction(engine, proposalId!, 'accept')).status).toBe('accepted');
      expect((await applyProposalAction(engine, proposalId!, 'undo')).status).toBe('undone');
      const [restored] = await engine.executeRaw<{ expired_at: string | null; valid_until: string | null; superseded_by: number | null }>(
        'SELECT expired_at, valid_until, superseded_by FROM facts WHERE id = $1',
        [oldId],
      );
      expect(restored?.expired_at).toBeNull();
      expect(restored?.valid_until).toBeNull();
      expect(restored?.superseded_by).toBeNull();
    });

    test('reject leaves conversation-derived facts untouched, world->private narrowing does not resurrect superseded claim, newer valid_from and expired superseder are admitted', async () => {
      const convSlug = 'conversations/claude-code/2026-04-02/chat-edge';
      const oldWorldId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug,
        fact: 'Alice works at Acme.',
        vecCos: 0.91,
        rowNum: 1,
        visibility: 'world',
        validFrom: '2026-04-02T00:00:00Z',
      });
      const newId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-08/chat-edge-2',
        fact: 'Alice moved to Globex.',
        vecCos: 1.0,
        rowNum: 1,
        visibility: 'world',
        validFrom: '2026-04-08T00:00:00Z',
      });

      // Reject path leaves both facts active
      const rejProp = await insertProposal(engine, {
        source_id: 'default',
        sweep_id: 'sweep-conv-rej',
        pair_index: 0,
        old_fact_id: oldWorldId,
        new_fact_id: newId,
        direction: 'new_supersedes_old',
        p_supersede: 0.92,
        threshold: 0.8,
        proposal_floor: 0.5,
        model_resolved: 'test:model',
      });
      expect((await rejectProposal(engine, rejProp!)).status).toBe('rejected');
      const [stillActive] = await engine.executeRaw<{ expired_at: string | null; superseded_by: number | null }>('SELECT expired_at, superseded_by FROM facts WHERE id = $1', [oldWorldId]);
      expect(stillActive?.expired_at).toBeNull();
      expect(stillActive?.superseded_by).toBeNull();

      // Accept supersede of the world fact
      const accProp = await insertProposal(engine, {
        source_id: 'default',
        sweep_id: 'sweep-conv-acc-edge',
        pair_index: 0,
        old_fact_id: oldWorldId,
        new_fact_id: newId,
        direction: 'new_supersedes_old',
        p_supersede: 0.95,
        threshold: 0.8,
        proposal_floor: 0.5,
        model_resolved: 'test:model',
      });
      expect((await applyProposalAction(engine, accProp!, 'accept')).status).toBe('accepted');

      // Re-extraction narrowing world -> private with same valid_from must NOT resurrect the superseded fact
      await replaceConversationFacts(
        engine,
        'default',
        convSlug,
        [{
          fact: 'Alice works at Acme.',
          kind: 'fact',
          entity_slug: 'people/alice-example',
          visibility: 'private',
          source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v2',
          confidence: 0.9,
          notability: 'medium',
          valid_from: new Date('2026-04-02T00:00:00Z'),
        }],
        { skipRelinkCarry: true },
      );
      const afterNarrow = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL AND superseded_by IS NULL",
        [convSlug],
      );
      expect(afterNarrow).toHaveLength(0);

      // Simulate line-586 historical narrowing (superseded row narrowed to private) then replay as world: must still NOT resurrect
      await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [oldWorldId]);
      await replaceConversationFacts(
        engine,
        'default',
        convSlug,
        [{
          fact: 'Alice works at Acme.',
          kind: 'fact',
          entity_slug: 'people/alice-example',
          visibility: 'world',
          source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v2b',
          confidence: 0.9,
          notability: 'medium',
          valid_from: new Date('2026-04-02T00:00:00Z'),
        }],
        { skipRelinkCarry: true },
      );
      const afterRoundTrip = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL AND superseded_by IS NULL",
        [convSlug],
      );
      expect(afterRoundTrip).toHaveLength(0);

      // A -> B -> A with a NEWER valid_from IS admitted
      await replaceConversationFacts(
        engine,
        'default',
        convSlug,
        [{
          fact: 'Alice works at Acme.',
          kind: 'fact',
          entity_slug: 'people/alice-example',
          visibility: 'world',
          source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v3',
          confidence: 0.9,
          notability: 'medium',
          valid_from: new Date('2026-05-01T00:00:00Z'),
        }],
        { skipRelinkCarry: true },
      );
      const afterLaterOccurrence = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL AND superseded_by IS NULL",
        [convSlug],
      );
      expect(afterLaterOccurrence).toHaveLength(1);

      // Multi-hop A -> B -> C (where B is expired because C superseded B) must NOT resurrect A on re-extraction
      const thirdId = await seedConvFact({
        entity: 'people/alice-example',
        convSlug: 'conversations/claude-code/2026-04-12/chat-edge-3',
        fact: 'Alice joined Initech.',
        vecCos: 1.0,
        rowNum: 1,
        visibility: 'world',
        validFrom: '2026-04-12T00:00:00Z',
      });
      const hop2Prop = await insertProposal(engine, {
        source_id: 'default',
        sweep_id: 'sweep-conv-hop2',
        pair_index: 0,
        old_fact_id: newId,
        new_fact_id: thirdId,
        direction: 'new_supersedes_old',
        p_supersede: 0.96,
        threshold: 0.8,
        proposal_floor: 0.5,
        model_resolved: 'test:model',
      });
      expect((await applyProposalAction(engine, hop2Prop!, 'accept')).status).toBe('accepted');
      await replaceConversationFacts(
        engine,
        'default',
        convSlug,
        [{
          fact: 'Alice works at Acme.',
          kind: 'fact',
          entity_slug: 'people/alice-example',
          visibility: 'world',
          source: CONVERSATION_FACTS_SOURCE_PREFIX + ':v4',
          confidence: 0.9,
          notability: 'medium',
          valid_from: new Date('2026-04-02T00:00:00Z'),
        }],
        { skipRelinkCarry: true },
      );
      const afterMultiHop = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL AND superseded_by IS NULL",
        [convSlug],
      );
      expect(afterMultiHop).toHaveLength(0);
    });
  });
}
