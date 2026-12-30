import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../delta-thread-saved-since.test.ts'));
