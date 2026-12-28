import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../recall-newer-fact-first-13260.test.ts'));
