/** Question words, a sentence's "or" and folder weights on PostgreSQL: the dual-backend cases in test/search/question-words-vote.test.ts. */
import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../search/question-words-vote.test.ts'));
