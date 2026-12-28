import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../fact-withdrawal-antijoin-plan-11350.test.ts'));
