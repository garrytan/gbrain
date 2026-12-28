import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../fact-provenance-antijoin-plan-11497.test.ts'));
