import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../f6-incremental-extraction.test.ts'));
