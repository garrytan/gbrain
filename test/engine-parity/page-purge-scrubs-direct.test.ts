/** Contract: purge scrubs remove only candidate slugs in the named source and report exact counts. */
import { expect } from 'bun:test';
import type { EvalCandidateInput } from '../../src/core/types.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
const { parityTest } = parityArms(testBackends());
const candidate = (query: string, source: string): EvalCandidateInput => ({
  tool_name: 'query', query, retrieved_slugs: ['notes/doomed', 'notes/keeper', 'notes/doomed'],
  retrieved_chunk_ids: [], source_ids: [source], expand_enabled: true, detail: 'medium', detail_resolved: 'high',
  vector_enabled: true, expansion_applied: false, latency_ms: 42, remote: false, job_id: null, subagent_id: null,
  embedding_column: 'embedding',
});
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
parityTest('feedback scrubs count every populated retrieval store, rewrite matching candidates, and retain other-source rows', {
  methods: ['deletePurgedFeedbackRows', 'insertRetrievalEvents', 'applyRetrievalRatings', 'logEvalCandidate', 'listEvalCandidates', 'putPage', 'addLink'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default', 'other']) for (const slug of ['notes/doomed', 'notes/keeper']) {
    await engine.putPage(slug, { type: 'note', title: 'Fixture', compiled_truth: 'body', frontmatter: {} }, { sourceId });
  }
  await engine.addLink('notes/doomed', 'notes/keeper', '', 'mentions');
  await engine.insertRetrievalEvents([
    { id: 'matching-retrieval', client_id: 'fixture', op: 'query',
      pages: [{ source_id: 'default', slug: 'notes/doomed', content_hash: null, rank: 1, cited: true }],
      links: [{ source_id: 'default', edge_key: 'notes/doomed|mentions|notes/keeper', to_slug: 'notes/keeper' }] },
    { id: 'other-retrieval', client_id: 'fixture', op: 'query',
      pages: [{ source_id: 'other', slug: 'notes/doomed', content_hash: null, rank: 1, cited: true }], links: [] },
  ]);
  await engine.applyRetrievalRatings({ eventId: 'matching-retrieval', clientId: 'fixture', signal: 'explicit', alpha: 0.5,
    targets: [{ kind: 'page', source_id: 'default', key: 'notes/doomed', rating: 5, content_hash: null },
      { kind: 'link', source_id: 'default', key: 'notes/doomed|mentions|notes/keeper', rating: 5, content_hash: null }] });
  await engine.applyRetrievalRatings({ eventId: 'other-retrieval', clientId: 'fixture', signal: 'explicit', alpha: 0.5,
    targets: [{ kind: 'page', source_id: 'other', key: 'notes/doomed', rating: 5, content_hash: null }] });
  await engine.logEvalCandidate(candidate('matching', 'default'));
  await engine.logEvalCandidate(candidate('other', 'other'));
  expect((await engine.deletePurgedFeedbackRows('default', []))['eval_candidates.retrieved_slugs']).toBe(0);
  const stripped = await engine.deletePurgedFeedbackRows('default', ['notes/doomed']);
  expect(stripped).toEqual({ retrieval_event_pages: 1, retrieval_event_links: 1, retrieval_feedback: 2,
    retrieval_weights: 2, 'eval_candidates.retrieved_slugs': 1 });
  expect((await engine.deletePurgedFeedbackRows('default', ['notes/doomed']))['eval_candidates.retrieved_slugs']).toBe(0);
  const rows = (await engine.listEvalCandidates()).map(c => ({ query: c.query, slugs: c.retrieved_slugs })).sort((a,b) => a.query.localeCompare(b.query));
  expect(rows).toEqual([{ query: 'matching', slugs: ['notes/keeper'] },
    { query: 'other', slugs: ['notes/doomed', 'notes/keeper', 'notes/doomed'] }]);
  return { stripped, rows };
});
parityTest('name store scrubs report their real empty state and query-cache clears refuse when no native store exists', {
  methods: ['deletePurgedNameStoreRows', 'clearQueryCache'],
}, async (engine, backend) => {
  const names = await engine.deletePurgedNameStoreRows('default', ['notes/doomed']);
  expect(names).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
  expect(await engine.deletePurgedNameStoreRows('missing', ['notes/doomed'])).toEqual(names);
  expect(await engine.deletePurgedNameStoreRows('default', [])).toEqual(names);
  if (backend === 'rust') {
    return refusal(() => engine.clearQueryCache('default'));
  } else {
    expect(await engine.clearQueryCache('default')).toBe(0);
    expect(await engine.clearQueryCache()).toBe(0);
  }
  return names;
});

// A NUL byte in a bound text parameter: Postgres refuses it with 22021 and its own message, with no member name in front.
const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const nulOutcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};
parityTest('deletePurgedNameStoreRows refuses a NUL source or slug with 22021, also for an empty slug list', {
  methods: ['deletePurgedNameStoreRows'],
}, async (engine) => {
  const view = {
    sourceNoSlugs: await nulOutcome(() => engine.deletePurgedNameStoreRows('def\u0000ault', [])),
    sourceOneSlug: await nulOutcome(() => engine.deletePurgedNameStoreRows('def\u0000ault', ['notes/a'])),
    slug: await nulOutcome(() => engine.deletePurgedNameStoreRows('default', ['notes/a\u0000'])),
    laterSlug: await nulOutcome(() => engine.deletePurgedNameStoreRows('default', ['notes/a', 'notes/b\u0000'])),
  };
  expect(view).toEqual({ sourceNoSlugs: NUL_REFUSAL, sourceOneSlug: NUL_REFUSAL, slug: NUL_REFUSAL, laterSlug: NUL_REFUSAL });
  return view;
});
