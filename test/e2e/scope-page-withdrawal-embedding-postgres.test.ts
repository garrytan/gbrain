import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../scope-page-withdrawal-embedding.test.ts'));
