import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../facts-withdrawal-lookup-plan-11477.test.ts'));
