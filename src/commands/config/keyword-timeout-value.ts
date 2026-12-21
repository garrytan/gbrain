/**
 * `config set` value checks for `search.keyword_statement_timeout_ms` and
 * `search.keyword_timeout_negative_cache_seconds` (#6495): nothing is written
 * when the value is outside the range the Postgres engine would accept,
 * because a stored value outside it reads as the default.
 */
import { exitCliError, usageError } from '../../cli/cli-error.ts';
import {
  KEYWORD_STATEMENT_TIMEOUT_DEFAULT_MS,
  KEYWORD_STATEMENT_TIMEOUT_KEY,
  KEYWORD_STATEMENT_TIMEOUT_MAX_MS,
  keywordStatementTimeoutValueProblem,
} from '../../core/postgres-engine/keyword-statement-timeout.ts';
import {
  KEYWORD_TIMEOUT_NEGATIVE_CACHE_DEFAULT_S,
  KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY,
  KEYWORD_TIMEOUT_NEGATIVE_CACHE_MAX_S,
  keywordTimeoutNegativeCacheValueProblem,
} from '../../core/postgres-engine/keyword-timeout-cache.ts';
import {
  CHUNK_FTS_CANDIDATE_CAP_DEFAULT,
  CHUNK_FTS_CANDIDATE_CAP_KEY,
  CHUNK_FTS_CANDIDATE_CAP_MAX,
  CHUNK_FTS_CANDIDATE_CAP_MIN,
  USE_CHUNK_FTS_KEY,
  chunkFtsCandidateCapValueProblem,
  useChunkFtsValueProblem,
} from '../../core/search/chunk-fts-config.ts';
import {
  VECTOR_BOUNDED_FALLBACK_KEY,
  vectorBoundedFallbackValueProblem,
} from '../../core/search/vector-fallback-admission.ts';

export function refuseInvalidKeywordTimeoutValue(key: string, value: string): void {
  if (key === VECTOR_BOUNDED_FALLBACK_KEY) {
    const problem = vectorBoundedFallbackValueProblem(value);
    if (!problem) return;
    exitCliError(usageError(problem, `Re-run with 'on' or 'off', e.g. gbrain config set ${VECTOR_BOUNDED_FALLBACK_KEY} off.`, {
      why: 'The Postgres bounded vector fallback admission switch accepts only on or off.',
      fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the value in effect; nothing was written.', requires_exclusive: false },
    }), 'config');
  }
  if (key === USE_CHUNK_FTS_KEY) {
    const problem = useChunkFtsValueProblem(value);
    if (!problem) return;
    exitCliError(usageError(problem, `Re-run with 'on' or 'off', e.g. gbrain config set ${USE_CHUNK_FTS_KEY} off.`, {
      why: 'The Postgres chunk_fts routing switch accepts only on or off.',
      fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the value in effect; nothing was written.', requires_exclusive: false },
    }), 'config');
  }
  if (key === CHUNK_FTS_CANDIDATE_CAP_KEY) {
    const problem = chunkFtsCandidateCapValueProblem(value);
    if (!problem) return;
    exitCliError(usageError(problem, `Re-run with an integer from ${CHUNK_FTS_CANDIDATE_CAP_MIN} to ${CHUNK_FTS_CANDIDATE_CAP_MAX}, e.g. gbrain config set ${CHUNK_FTS_CANDIDATE_CAP_KEY} ${CHUNK_FTS_CANDIDATE_CAP_DEFAULT}.`, {
      why: 'The Postgres chunk_fts candidate cap accepts only integers in 50000..500000.',
      fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the value in effect; nothing was written.', requires_exclusive: false },
    }), 'config');
  }
  if (key === KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY) {
    const problem = keywordTimeoutNegativeCacheValueProblem(value);
    if (!problem) return;
    exitCliError(usageError(problem, `Re-run with an integer number of seconds, e.g. gbrain config set ${KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY} ${KEYWORD_TIMEOUT_NEGATIVE_CACHE_DEFAULT_S} (0 turns the cache off; the cap is ${KEYWORD_TIMEOUT_NEGATIVE_CACHE_MAX_S}).`, {
      why: 'The Postgres engine treats a value outside 0..86400 as the default (600 seconds), so writing it would change nothing.',
      fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the value in effect; nothing was written.', requires_exclusive: false },
    }), 'config');
  }
  if (key !== KEYWORD_STATEMENT_TIMEOUT_KEY) return;
  const problem = keywordStatementTimeoutValueProblem(value);
  if (!problem) return;
  exitCliError(usageError(problem, `Re-run with an integer number of milliseconds, e.g. gbrain config set ${KEYWORD_STATEMENT_TIMEOUT_KEY} ${KEYWORD_STATEMENT_TIMEOUT_DEFAULT_MS} (the cap is ${KEYWORD_STATEMENT_TIMEOUT_MAX_MS}).`, {
    why: 'The Postgres engine reads the keyword statement timeout once per connection and treats a value outside 1000..60000 as the default, so writing it would change nothing.',
    fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the value in effect; nothing was written.', requires_exclusive: false },
  }), 'config');
}
