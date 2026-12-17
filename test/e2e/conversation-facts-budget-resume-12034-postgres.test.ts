import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../conversation-facts-budget-resume-12034.test.ts'));
