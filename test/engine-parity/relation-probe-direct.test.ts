/** Contract: relation probes recognize installed logical stores, public prefixes and unquoted case folding, without inventing unknown names. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('relation presence recognizes page, fact, request, retrieval, and other live native stores with public qualification', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['pages','facts','persistence_requests','retrieval_event_pages','retrieval_event_links','retrieval_feedback','retrieval_weights','persistence_worktree_refreshes','shared_skill_revisions','link_edge_proposals','drift_decisions','session_context_state','sync_notifier_sources','take_grade_cache','public.pages','PAGES']) expect(await engine.relationExists(name)).toBe(true);
  return true;
});
parityTest('relation presence does not invent unknown relation names', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['fixture_absent_relation','public.fixture_absent_relation','FIXTURE_ABSENT_RELATION']) expect(await engine.relationExists(name)).toBe(false);
  return false;
});
