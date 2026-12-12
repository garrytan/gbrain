/** Contract: relation probes return the SQL catalog or refuse when the native store cannot answer honestly. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const UNSUPPORTED_NATIVE_RELATIONS = [
  'conversation_parser_llm_cache', 'eval_takes_quality_runs', 'memory_proposals', 'migration_impact_log',
  'persistence_graduation', 'source_ingestion_receipts', 'think_ab_results', 'page_body_staging_parts',
  'learning_items', 'model_batch_items', 'people_candidate_labels',
  'core_edit_notices', 'page_view_digests', 'query_cache', 'drift_decisions',
] as const;

async function expectNativeRelationRefusal(relation: string, run: () => Promise<unknown>): Promise<never> {
  try {
    await run();
  } catch (error) {
    expect(error).toMatchObject({
      code: 'engine_capability_missing',
      reason: 'pages',
      detail: `member=relationExists (relation ${relation} is not stored natively) capability=pages outcome=none written=nothing`,
    });
    throw error;
  }
  throw new Error('expected relationExists to refuse unsupported native relation');
}

parityTest('relation presence recognizes page, fact, request, retrieval, and other native stores with public qualification', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['pages','facts','persistence_requests','retrieval_event_pages','retrieval_event_links','retrieval_feedback','retrieval_weights','persistence_worktree_refreshes','shared_skill_revisions','link_edge_proposals','session_context_state','sync_notifier_sources','take_grade_cache','public.pages','PAGES']) expect(await engine.relationExists(name)).toBe(true);
  return true;
});
parityTest('stored receipt relation presence must succeed, never end on a typed refusal', {
  methods: ['relationExists'],
}, async engine => {
  for (const name of ['people_promotion_receipts', 'public.people_promotion_receipts', 'PEOPLE_PROMOTION_RECEIPTS']) {
    const answer = await engine.relationExists(name).then(value => ({ present: value }), error => ({ refused: String(error?.code) }));
    expect(answer).toEqual({ present: true });
  }
  return true;
});
for (const table of UNSUPPORTED_NATIVE_RELATIONS) {
  parityTest(`relation presence reports ${table} on SQL and refuses its unsupported native store`, {
    // putPage and getPage only set the page up: the case ends on the refusal, so it does not compare them.
    methods:['relationExists'],
    declines: [{ member: 'relationExists', option: `relation ${table} is not stored natively` }],
  }, async (engine, backend) => {
    await engine.putPage('notes/relation-fixture', { type: 'note', title: 'Relation fixture', compiled_truth: table });
    expect((await engine.getPage('notes/relation-fixture'))?.compiled_truth).toBe(table);
    if (backend === 'rust') return expectNativeRelationRefusal(table, () => engine.relationExists(table));
    expect(await engine.relationExists(table)).toBe(true);
    return true;
  });
}
for (const name of ['public.query_cache', 'QUERY_CACHE']) {
  parityTest(`relation presence refuses unsupported query cache spelled ${name}`, {
    methods:['relationExists'],
    declines: [{ member: 'relationExists', option: 'relation query_cache is not stored natively' }],
  }, async (engine, backend) => {
    if (backend === 'rust') return expectNativeRelationRefusal('query_cache', () => engine.relationExists(name));
    expect(await engine.relationExists(name)).toBe(true);
    return true;
  });
}
parityTest('relation presence refuses the unmodelled take-drift decision store on Rust', {
  methods:['relationExists'],
  declines: [{ member: 'relationExists', option: 'relation drift_decisions is not stored natively' }],
}, async (engine, backend) => {
  if (backend === 'rust') return expectNativeRelationRefusal('drift_decisions', () => engine.relationExists('drift_decisions'));
  expect(await engine.relationExists('drift_decisions')).toBe(true);
  return true;
});
parityTest('relation presence does not invent unknown relation names', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['fixture_absent_relation','public.fixture_absent_relation','FIXTURE_ABSENT_RELATION']) expect(await engine.relationExists(name)).toBe(false);
  return false;
});
