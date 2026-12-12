/**
 * BrainEngine parity — the captured eval queries `gbrain eval suspected-contradictions` replays
 * (src/core/engine-sql/contradictions-cycle.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listEvalCandidateQueries answers the query text of the captured candidates, newest first, up to the limit,
 *    and none on an empty log.
 *  - Regression: an engine that orders oldest first, or ignores the limit, replays the wrong captured queries.
 *  - Why existing coverage misses it: the read was raw SQL inside the command, so no engine arm ran it.
 *  - Seam: none. Candidates are logged through the typed logEvalCandidate member.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: captured eval queries', () => {
  parityTest('the captured queries come newest first up to the limit', {
    methods: ['logEvalCandidate', 'listEvalCandidateQueries'],
  }, async (engine) => {
    const candidate = (query: string) => ({
      tool_name: 'query' as const, query, retrieved_slugs: [], retrieved_chunk_ids: [], source_ids: ['default'], expand_enabled: null, detail: null,
      detail_resolved: null, vector_enabled: false, expansion_applied: false, latency_ms: 1, remote: false, job_id: null, subagent_id: null,
    });
    const out: Record<string, unknown> = { noQueries: await engine.listEvalCandidateQueries(5) };
    for (const q of ['first query', 'second query', 'third query']) await engine.logEvalCandidate(candidate(q));
    out.queries = await engine.listEvalCandidateQueries(100);
    out.limited = await engine.listEvalCandidateQueries(2);
    expect(out).toEqual({ noQueries: [], queries: ['third query', 'second query', 'first query'], limited: ['third query', 'second query'] });
    return out;
  });
});
