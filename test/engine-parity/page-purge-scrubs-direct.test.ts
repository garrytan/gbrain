/** Contract: purge scrubs remove only candidate slugs in the named source and report exact counts. */
import { expect } from 'bun:test';
import type { EvalCandidateInput } from '../../src/core/types.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const candidate = (query: string, source: string): EvalCandidateInput => ({
  tool_name: 'query', query, retrieved_slugs: ['notes/doomed', 'notes/keeper', 'notes/doomed'],
  retrieved_chunk_ids: [], source_ids: [source], expand_enabled: true, detail: 'medium', detail_resolved: 'high',
  vector_enabled: true, expansion_applied: false, latency_ms: 42, remote: false, job_id: null, subagent_id: null,
  embedding_column: 'embedding',
});
parityTest('feedback scrubs rewrite matching candidates once and retain other source candidates', {
  methods: ['deletePurgedFeedbackRows', 'logEvalCandidate', 'listEvalCandidates', 'putPage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default', 'other']) for (const slug of ['notes/doomed', 'notes/keeper']) {
    await engine.putPage(slug, { type: 'note', title: 'Fixture', compiled_truth: 'body', frontmatter: {} }, { sourceId });
  }
  await engine.logEvalCandidate(candidate('matching', 'default'));
  await engine.logEvalCandidate(candidate('other', 'other'));
  expect((await engine.deletePurgedFeedbackRows('default', []))['eval_candidates.retrieved_slugs']).toBe(0);
  const stripped = await engine.deletePurgedFeedbackRows('default', ['notes/doomed']);
  expect(stripped).toEqual({ retrieval_event_pages: 0, retrieval_event_links: 0, retrieval_feedback: 0,
    retrieval_weights: 0, 'eval_candidates.retrieved_slugs': 1 });
  expect((await engine.deletePurgedFeedbackRows('default', ['notes/doomed']))['eval_candidates.retrieved_slugs']).toBe(0);
  const rows = (await engine.listEvalCandidates()).map(c => ({ query: c.query, slugs: c.retrieved_slugs })).sort((a,b) => a.query.localeCompare(b.query));
  expect(rows).toEqual([{ query: 'matching', slugs: ['notes/keeper'] },
    { query: 'other', slugs: ['notes/doomed', 'notes/keeper', 'notes/doomed'] }]);
  return { stripped, rows };
});
parityTest('name store scrubs and cache clears report empty counts without inventing missing stores', {
  methods: ['deletePurgedNameStoreRows', 'clearQueryCache'],
}, async engine => {
  const names = await engine.deletePurgedNameStoreRows('default', ['notes/doomed']);
  expect(names).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
  expect(await engine.deletePurgedNameStoreRows('missing', ['notes/doomed'])).toEqual(names);
  expect(await engine.deletePurgedNameStoreRows('default', [])).toEqual(names);
  expect(await engine.clearQueryCache('default')).toBe(0);
  expect(await engine.clearQueryCache()).toBe(0);
  return names;
});
