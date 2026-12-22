import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../lost-answer-recovery.test.ts'));
