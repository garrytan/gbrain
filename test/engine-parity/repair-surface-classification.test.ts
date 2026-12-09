/** Populated classification and guarded text restoration, part 7.4 surface proof. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const PAGE = 'notes/redacted-example';

describe('engine parity: repair classification surface', () => {
  parityTest('capture classification finds owner twins and respects source, lane and id filters', {
    methods: ['listSessionFactsForClassification', 'listSessionFactTwins', 'listCapturedFactsForClassification'],
  }, async engine => {
    await engine.insertFact({ fact: 'A shared example.', source: 'chat', entity_slug: ENTITY, visibility: 'world' }, { source_id: 'default' });
    const captured = await engine.insertFact({ fact: 'A shared example.', source: 'hook:writeback', source_session: 'capture-example', entity_slug: ENTITY, visibility: 'world' }, { source_id: 'default' });
    const id = captured.id;
    const sessions = await engine.listSessionFactsForClassification(['default'], ['hook:writeback'], [id]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ fact: 'A shared example.', source_session: 'capture-example' });
    expect(await engine.listSessionFactsForClassification(['another-source'], ['hook:writeback'], null)).toEqual([]);
    expect(await engine.listSessionFactsForClassification(['default'], ['missing-lane'], null)).toEqual([]);
    const twins = await engine.listSessionFactTwins([id], ['hook:writeback']);
    expect(twins).toHaveLength(1);
    expect(twins[0]!.owner_twin).toBe(true);
    const candidates = await engine.listCapturedFactsForClassification(['default'], ['hook:writeback'], [id]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ fact: 'A shared example.', legit_twin: true });
    expect(candidates[0]!.fingerprint.length).toBeGreaterThan(0);
    expect(await engine.listCapturedFactsForClassification(['default'], ['hook:writeback'], [])).toEqual([]);
    return { sessions: sessions.map(row => row.fact), ownerTwin: twins[0]!.owner_twin, legitTwin: candidates[0]!.legit_twin };
  });

  parityTest('redacted text restore checks the complete preview and projected fence rows track the new text', {
    methods: ['listRedactedFactCandidates', 'restoreRedactedFactTexts', 'listProjectedFenceRows'],
  }, async engine => {
    await engine.putPage(PAGE, { type: 'note', title: 'Redacted example', compiled_truth: 'Body.', timeline: '' });
    const { ids } = await engine.insertFacts([{ fact: '[redacted example]', source: 'cli:extract-conversation-facts', entity_slug: ENTITY,
      source_markdown_slug: PAGE, row_num: 3, visibility: 'world' }], { source_id: 'default' });
    const id = ids[0]!;
    const before = await engine.listRedactedFactCandidates(['default'], [id]);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ fact: '[redacted example]', row_num: 3, entity_slug: ENTITY });
    expect(await engine.listRedactedFactCandidates(['another-source'], null)).toEqual([]);
    expect(await engine.listProjectedFenceRows('default', PAGE, [3], ['[redacted example]'])).toEqual([3]);
    const restore = { id, from_text: '[redacted example]', to_text: 'A restored example.', visibility: 'world', entity_slug: ENTITY, source_markdown_slug: PAGE, row_num: 3 };
    expect(await engine.restoreRedactedFactTexts('another-source', [restore], 'restore-example')).toEqual([]);
    expect(await engine.restoreRedactedFactTexts('default', [{ ...restore, row_num: 4 }], 'restore-example')).toEqual([]);
    expect(await engine.restoreRedactedFactTexts('default', [restore], 'restore-example')).toEqual([id]);
    expect(await engine.restoreRedactedFactTexts('default', [restore], 'restore-example')).toEqual([]);
    expect(await engine.listRedactedFactCandidates(['default'], [id])).toEqual([]);
    expect(await engine.listProjectedFenceRows('default', PAGE, [3], ['[redacted example]'])).toEqual([]);
    expect(await engine.listProjectedFenceRows('default', PAGE, [3], ['A restored example.'])).toEqual([3]);
    const row = (await engine.listFactRowsByIds(['default'], [id]))[0]!;
    expect(row.context).toContain('restore-example');
    const fence = row as unknown as { row_num: number | null; source_markdown_slug: string | null };
    expect(fence.row_num).toBe(3);
    expect(fence.source_markdown_slug).toBe(PAGE);
    return { text: row.fact, context: row.context, row: fence.row_num, holdingPage: fence.source_markdown_slug };
  });
});
